using System.Collections.Generic;
using System.Text.Json;
using AgentPlay.Core;

namespace AgentPlay.Tests;

public sealed class ReplayFormatTests
{
    private static readonly string[] Inputs =
    {
        "{\"moveX\":0,\"moveZ\":1,\"attack\":true,\"pause\":false}",
        "{\"moveX\":1,\"moveZ\":0,\"attack\":false,\"pause\":false}",
    };

    private static readonly string[] Observations =
    {
        "{\"tick\":0,\"state\":\"Running\"}",
        "{\"tick\":1,\"state\":\"Running\"}",
        "{\"tick\":2,\"state\":\"Running\"}",
    };

    [Fact]
    public void BuildAndParse_RoundTripsSeedInputsAndObservations()
    {
        string json = AgentPlayReplayFormat.Build(24301, Inputs, Observations);

        AgentPlayReplay replay = AgentPlayReplayFormat.Parse(json);

        Assert.Equal(24301UL, replay.Seed);
        Assert.Equal(2, replay.Ticks);
        Assert.Equal(Inputs, replay.Inputs);
        Assert.Equal(Observations, replay.Observations);
        using JsonDocument document = JsonDocument.Parse(json);
        Assert.Equal(1, document.RootElement.GetProperty("schemaVersion").GetInt32());
        Assert.Equal(2, document.RootElement.GetProperty("ticks").GetInt32());
    }

    [Fact]
    public void Build_EmptyRunHasOneObservation()
    {
        string json = AgentPlayReplayFormat.Build(7, [], [Observations[0]]);

        AgentPlayReplay replay = AgentPlayReplayFormat.Parse(json);

        Assert.Equal(0, replay.Ticks);
        Assert.Empty(replay.Inputs);
        Assert.Single(replay.Observations);
    }

    [Fact]
    public void Build_RejectsMismatchedCountsAndInvalidJson()
    {
        Assert.Throws<ArgumentException>(
            () => AgentPlayReplayFormat.Build(1, Inputs, [Observations[0]]));
        Assert.Throws<ArgumentException>(
            () => AgentPlayReplayFormat.Build(1, Inputs, [Observations[0], Observations[1]]));
        Assert.Throws<ArgumentException>(
            () => AgentPlayReplayFormat.Build(1, ["not json"], Observations));
        Assert.Throws<ArgumentException>(
            () => AgentPlayReplayFormat.Build(1, ["[]"], Observations));
        Assert.Throws<ArgumentException>(
            () => AgentPlayReplayFormat.Build(1, Inputs, [Observations[0], Observations[1], "[]"]));
    }

    [Fact]
    public void Build_RejectsTooManyTicks()
    {
        var inputs = new List<string>();
        var observations = new List<string> { "{}" };
        for (int i = 0; i < AgentPlayReplayFormat.MaxTicks + 1; i++)
        {
            inputs.Add("{}");
            observations.Add("{}");
        }

        Assert.Throws<ArgumentOutOfRangeException>(
            () => AgentPlayReplayFormat.Build(1, inputs, observations));
    }

    [Fact]
    public void Parse_RejectsInvalidEnvelope()
    {
        Assert.Throws<FormatException>(() => AgentPlayReplayFormat.Parse(" "));
        Assert.Throws<FormatException>(() => AgentPlayReplayFormat.Parse("[]"));
        Assert.Throws<FormatException>(() => AgentPlayReplayFormat.Parse("{"));
        Assert.Throws<FormatException>(
            () => AgentPlayReplayFormat.Parse("{\"schemaVersion\":2,\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[{}]}"));
        Assert.Throws<FormatException>(
            () => AgentPlayReplayFormat.Parse("{\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[{}]}"));
        Assert.Throws<FormatException>(
            () => AgentPlayReplayFormat.Parse("{\"schemaVersion\":1,\"seed\":-1,\"ticks\":0,\"inputs\":[],\"observations\":[{}]}"));
        Assert.Throws<FormatException>(
            () => AgentPlayReplayFormat.Parse("{\"schemaVersion\":1,\"seed\":1.5,\"ticks\":0,\"inputs\":[],\"observations\":[{}]}"));
        Assert.Throws<FormatException>(
            () => AgentPlayReplayFormat.Parse("{\"schemaVersion\":1,\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[]}"));
        Assert.Throws<FormatException>(
            () => AgentPlayReplayFormat.Parse("{\"schemaVersion\":1,\"seed\":1,\"ticks\":2,\"inputs\":[],\"observations\":[{}]}"));
        Assert.Throws<FormatException>(
            () => AgentPlayReplayFormat.Parse("{\"schemaVersion\":1,\"seed\":1,\"inputs\":[],\"observations\":[{}]}"));
        Assert.Throws<FormatException>(
            () => AgentPlayReplayFormat.Parse("{\"schemaVersion\":1,\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[1]}"));
        Assert.Throws<FormatException>(
            () => AgentPlayReplayFormat.Parse("{\"schemaVersion\":1,\"seed\":1,\"ticks\":1,\"inputs\":[1],\"observations\":[{},{}]}"));
    }
}
