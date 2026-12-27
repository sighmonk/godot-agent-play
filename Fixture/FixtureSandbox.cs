using System;
using System.Collections.Generic;
using System.Globalization;
using System.Threading.Tasks;
using AgentPlay.Core;
using AgentPlay.Godot;
using Godot;

namespace Fixture;

/// <summary>
/// Headless self-check for the reference adapter and the generic harness/bridge layer: seeded
/// determinism, canonical normalization, pause handling, policy/scenario execution, condition
/// parsing and replay build/verify round-trips. Prints <c>[FixtureSandbox] PASS ...</c> and exits 0
/// on success; prints <c>[FixtureSandbox] FAIL ...</c> and exits 1 otherwise.
/// </summary>
public partial class FixtureSandbox : Node
{
    private readonly List<string> _failures = new();

    public override void _Ready()
    {
        ProcessMode = ProcessModeEnum.Always;
        _ = RunAsync();
    }

    private async Task RunAsync()
    {
        try
        {
            FixtureAdapter adapter = CreateAdapter();
            var harness = new AgentPlayHarness { Name = "AgentPlayHarness", RecordTrace = true };
            AddChild(harness);
            harness.Configure(adapter);
            AgentPlayManifest manifest = adapter.Manifest;
            AgentPlayManifestValidator.Validate(manifest);
            Check(manifest.Name == "fixture", "manifest name");
            Check(manifest.Scenarios.Count == 2, "manifest scenarios");

            string idle = FixtureAdapter.FormatAction(0, 0, false, false);
            string moveUp = FixtureAdapter.FormatAction(0, 1, false, false);

            harness.Start(24301);
            AgentPlayObservation initial = harness.Observe();
            Check(harness.Tick == 0, "tick 0 at start");
            Check(initial.Numbers["time"] == 0, "time 0 at start");
            Check(initial.Texts["state"] == FixtureAdapter.StateRunning, "state running at start");
            string initialJson = initial.Json;
            Check(initialJson.Contains("\"tick\":0", StringComparison.Ordinal), "observation tick 0 json");
            await harness.StepAsync(idle, 5);
            AgentPlayObservation afterIdle = harness.Observe();
            Check(harness.Tick == 5, "idle 5 ticks");
            Check(afterIdle.Texts["state"] == FixtureAdapter.StateRunning, "still running");
            Check(afterIdle.Json != initialJson, "observation advances");
            Check(afterIdle.Numbers["time"] > 0, "time advances");
            harness.Stop();
            Check(!harness.IsRunning, "stopped");

            harness.Start(24301);
            await harness.StepAsync(moveUp, 10);
            AgentPlayObservation moved = harness.Observe();
            double movedZ = ReadPlayerZ(moved.Json);
            Check(movedZ > 0.79 && movedZ < 0.81, $"movement z {Format(movedZ)}");
            harness.Stop();

            string normalizedDiagonal = adapter.NormalizeAction("{\"moveX\":1,\"moveZ\":1}");
            Check(
                normalizedDiagonal == "{\"moveX\":0.707107,\"moveZ\":0.707107,\"attack\":false,\"pause\":false}",
                "normalize diagonal: " + normalizedDiagonal);
            bool rejectedUnknown = false;
            try
            {
                adapter.NormalizeAction("{\"bogus\":1}");
            }
            catch (FormatException)
            {
                rejectedUnknown = true;
            }

            Check(rejectedUnknown, "reject unknown action field");
            bool rejectedRange = false;
            try
            {
                adapter.NormalizeAction("{\"moveX\":2}");
            }
            catch (FormatException)
            {
                rejectedRange = true;
            }

            Check(rejectedRange, "reject out-of-range movement");

            harness.Start(24301);
            AgentPlayObservation beforePause = harness.Observe();
            await harness.StepAsync(FixtureAdapter.FormatAction(0, 0, false, true), 1);
            AgentPlayObservation paused = harness.Observe();
            Check(paused.Texts["state"] == FixtureAdapter.StatePaused, "pause state");
            Check(paused.Numbers["time"] == beforePause.Numbers["time"], "time frozen while paused");
            Check(harness.Tick == 1, "pause consumes a harness tick");
            await harness.StepAsync(FixtureAdapter.FormatAction(0, 0, false, true), 1);
            AgentPlayObservation resumed = harness.Observe();
            Check(resumed.Texts["state"] == FixtureAdapter.StateRunning, "resume state");
            Check(
                Math.Abs(resumed.Numbers["time"] - (1.0 / Engine.PhysicsTicksPerSecond)) < 1e-6,
                "time advances after resume: " + Format(resumed.Numbers["time"]));
            harness.Stop();

            await VerifyDeterminismAsync(harness, adapter);
            await VerifyReplayRoundTripAsync(harness, adapter);
            await VerifyRepeatedRunsAsync(harness, adapter);
            await VerifyScenarioAsync(harness, adapter, manifest, "idle-2s");
            await VerifyScenarioAsync(harness, adapter, manifest, "first-kill");
            VerifyConditions(manifest);

            harness.Start(1);
            AgentPlayObservation seedOne = harness.Observe();
            harness.Stop();
            harness.Start(24301);
            AgentPlayObservation seedOther = harness.Observe();
            harness.Stop();
            Check(
                !string.Equals(seedOne.Texts["state"], string.Empty, StringComparison.Ordinal)
                && seedOne.Json.Contains("\"seed\":1", StringComparison.Ordinal)
                && seedOther.Json.Contains("\"seed\":24301", StringComparison.Ordinal),
                "seed recorded in observation");
            Check(
                !string.Equals(
                    seedOne.Json.Substring(seedOne.Json.IndexOf("\"enemy\"", StringComparison.Ordinal)),
                    seedOther.Json.Substring(seedOther.Json.IndexOf("\"enemy\"", StringComparison.Ordinal)),
                    StringComparison.Ordinal),
                "seed changes enemy position");
        }
        catch (Exception exception)
        {
            Fail("unexpected exception: " + exception);
        }

        if (_failures.Count == 0)
        {
            GD.Print("[FixtureSandbox] PASS adapter harness policies conditions replay repeated10");
            GetTree().Quit(0);
        }
        else
        {
            for (int i = 0; i < _failures.Count; i++)
            {
                GD.Print("[FixtureSandbox] FAIL " + _failures[i]);
            }

            GetTree().Quit(1);
        }
    }

    private async Task VerifyDeterminismAsync(AgentPlayHarness harness, FixtureAdapter adapter)
    {
        string[] actions =
        {
            FixtureAdapter.FormatAction(0, 1, false, false),
            FixtureAdapter.FormatAction(0, 1, false, false),
            FixtureAdapter.FormatAction(0.5, 0.5, true, false),
            FixtureAdapter.FormatAction(0, 0, true, false),
            FixtureAdapter.FormatAction(-1, 0, true, false),
            FixtureAdapter.FormatAction(0, -1, false, false),
        };
        var normalized = new List<string>();
        for (int i = 0; i < actions.Length; i++)
        {
            normalized.Add(adapter.NormalizeAction(actions[i]));
        }

        harness.Start(77);
        var batchTrace = new List<string>();
        await harness.StepAsync(normalized);
        for (int i = 0; i < harness.Trace.Count; i++)
        {
            batchTrace.Add(harness.Trace[i].Json);
        }

        string batchFinal = harness.Observe().Json;
        harness.Stop();

        harness.Start(77);
        var singleTrace = new List<string>();
        for (int i = 0; i < normalized.Count; i++)
        {
            await harness.StepAsync(normalized[i]);
            singleTrace.Add(harness.Trace[harness.Trace.Count - 1].Json);
        }

        string singleFinal = harness.Observe().Json;
        harness.Stop();
        singleTrace.Insert(0, batchTrace[0]);
        Check(batchFinal == singleFinal, "batch vs single final observation");
        Check(batchTrace.Count == normalized.Count + 1, "trace count includes tick 0");
        Check(TraceMatches(batchTrace, singleTrace), "batch vs single trace");
        Check(batchTrace[batchTrace.Count - 1] == batchFinal, "batch trace matches final");
    }

    private async Task VerifyReplayRoundTripAsync(AgentPlayHarness harness, FixtureAdapter adapter)
    {
        var inputs = new List<string>();
        harness.Start(24301);
        for (int i = 0; i < 80; i++)
        {
            string action = i < 45
                ? FixtureAdapter.FormatAction(0, 1, true, false)
                : FixtureAdapter.FormatAction(0, 0, true, false);
            string normalized = adapter.NormalizeAction(action);
            await harness.StepAsync(normalized);
            inputs.Add(normalized);
            if (harness.Observe().Numbers["kills"] >= 1)
            {
                break;
            }
        }

        IReadOnlyList<AgentPlayObservation> trace = harness.Trace;
        var observations = new List<string>(trace.Count);
        for (int i = 0; i < trace.Count; i++)
        {
            observations.Add(trace[i].Json);
        }

        string replayText = AgentPlayReplayFormat.Build(harness.Seed, inputs, observations);
        AgentPlayReplay parsed = AgentPlayReplayFormat.Parse(replayText);
        Check(parsed.Seed == 24301, "replay seed");
        Check(parsed.Ticks == inputs.Count, "replay tick count");
        Check(parsed.Observations.Count == inputs.Count + 1, "replay observations count");
        harness.Stop();

        harness.Start(parsed.Seed);
        await harness.StepAsync(parsed.Inputs);
        bool matches = harness.Trace.Count == parsed.Observations.Count;
        if (matches)
        {
            for (int i = 0; i < parsed.Observations.Count; i++)
            {
                if (!string.Equals(harness.Trace[i].Json, parsed.Observations[i], StringComparison.Ordinal))
                {
                    matches = false;
                    break;
                }
            }
        }

        Check(matches, "replay verification matches");
        Check(harness.Observe().Numbers["kills"] >= 1, "replay reached kill");
        harness.Stop();
    }

    private async Task VerifyRepeatedRunsAsync(AgentPlayHarness harness, FixtureAdapter adapter)
    {
        var inputs = new List<string>();
        string diagonal = adapter.NormalizeAction(FixtureAdapter.FormatAction(-0.083045, 0.996546, true, false));
        string attack = adapter.NormalizeAction(FixtureAdapter.FormatAction(0.5, 0.5, true, false));
        for (int i = 0; i < 24; i++)
        {
            inputs.Add(i % 4 == 3 ? attack : diagonal);
        }

        List<string>? baseline = null;
        for (int run = 0; run < 10; run++)
        {
            harness.Start(4242);
            await harness.StepAsync(inputs);
            var trace = new List<string>(harness.Trace.Count);
            for (int i = 0; i < harness.Trace.Count; i++)
            {
                trace.Add(harness.Trace[i].Json);
            }

            harness.Stop();
            if (baseline == null)
            {
                baseline = trace;
            }
            else
            {
                Check(TraceMatches(baseline, trace), $"repeated run {run + 1} trace matches");
            }
        }
    }

    private async Task VerifyScenarioAsync(
        AgentPlayHarness harness,
        FixtureAdapter adapter,
        AgentPlayManifest manifest,
        string scenarioId)
    {
        AgentPlayScenario? scenario = null;
        for (int i = 0; i < manifest.Scenarios.Count; i++)
        {
            if (manifest.Scenarios[i].Id == scenarioId)
            {
                scenario = manifest.Scenarios[i];
                break;
            }
        }

        Check(scenario != null, "scenario exists: " + scenarioId);
        if (scenario == null)
        {
            return;
        }

        AgentPlayCondition condition = AgentPlayCondition.Parse(scenario.Condition, manifest.Metrics);
        IAgentPlayPolicy policy = adapter.CreatePolicy(scenario.Policy, scenario.OptionsJson);
        harness.Start(scenario.Seed);
        AgentPlayObservation observation = harness.Observe();
        int ticks = 0;
        bool reached = false;
        int limit = (int)Math.Ceiling(scenario.TimeoutMs / 1000d * Engine.PhysicsTicksPerSecond);
        while (ticks <= limit)
        {
            if (condition.Evaluate(observation))
            {
                reached = true;
                break;
            }

            string action = adapter.NormalizeAction(policy.Decide(observation));
            observation = await harness.StepAsync(action);
            ticks++;
        }

        Check(reached, "scenario reached: " + scenarioId);
        Check(ticks < limit, "scenario within timeout: " + scenarioId);
        if (scenarioId == "first-kill")
        {
            Check(observation.Numbers["kills"] >= 1, "first-kill defeated enemy");
        }

        harness.Stop();
    }

    private void VerifyConditions(AgentPlayManifest manifest)
    {
        AgentPlayCondition condition = AgentPlayCondition.Parse(
            "kills >= 1 and (state == \"Running\" or state == Paused)",
            manifest.Metrics);
        var baseline = new AgentPlayObservation(
            "{}",
            new Dictionary<string, double>
            {
                ["kills"] = 0,
                ["time"] = 0,
            },
            new Dictionary<string, string> { ["state"] = "Running" });
        Check(!condition.Evaluate(baseline), "condition false at baseline");
        var killed = new AgentPlayObservation(
            "{}",
            new Dictionary<string, double>
            {
                ["kills"] = 1,
                ["time"] = 0,
            },
            new Dictionary<string, string> { ["state"] = "Running" });
        Check(condition.Evaluate(killed), "condition true after kill");
        bool unknownRejected = false;
        try
        {
            AgentPlayCondition.Parse("bogus > 1", manifest.Metrics);
        }
        catch (FormatException)
        {
            unknownRejected = true;
        }

        Check(unknownRejected, "unknown condition metric rejected");
        bool textOrderRejected = false;
        try
        {
            AgentPlayCondition.Parse("state > 1", manifest.Metrics);
        }
        catch (FormatException)
        {
            textOrderRejected = true;
        }

        Check(textOrderRejected, "text ordering rejected");
    }

    private FixtureAdapter CreateAdapter()
    {
        var adapter = new FixtureAdapter { Name = "Adapter" };
        AddChild(adapter);
        return adapter;
    }

    private static bool TraceMatches(List<string> left, List<string> right)
    {
        if (left.Count != right.Count)
        {
            return false;
        }

        for (int i = 0; i < left.Count; i++)
        {
            if (!string.Equals(left[i], right[i], StringComparison.Ordinal))
            {
                return false;
            }
        }

        return true;
    }

    private static double ReadPlayerZ(string observationJson)
    {
        using var document = System.Text.Json.JsonDocument.Parse(observationJson);
        return document.RootElement.GetProperty("player").GetProperty("z").GetDouble();
    }

    private static string Format(double value)
    {
        return value.ToString("0.######", CultureInfo.InvariantCulture);
    }

    private void Check(bool condition, string name)
    {
        if (!condition)
        {
            _failures.Add(name);
        }
    }

    private void Fail(string message)
    {
        _failures.Add(message);
    }
}
