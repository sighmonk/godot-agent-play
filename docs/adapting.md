# Adapting your game

`godot-agent-play` is generic: the harness, bridge, condition parser, replay format and MCP server
know nothing about your game. Your adapter owns the rules and decides how to start a seeded run,
normalize actions, apply one action per physics tick, capture an observation and create policies.

## Supported Godot versions

The addon is C# and requires a Godot 4 .NET editor/export build. Standard Godot builds without
.NET cannot load C# scripts.

| Godot | Status | .NET target | Notes |
| --- | --- | --- | --- |
| 4.8.x .NET | Supported (primary) | `net10.0` | `Godot.NET.Sdk` `4.8.0`; CI runs 4.8.0. |
| 4.7.x .NET | Supported | `net8.0` | `Godot.NET.Sdk` `4.7.x`; CI runs 4.7.2 with .NET 8. |
| 4.6.x and older 4.x .NET | Not supported | — | Untested; use Godot 4.7 or 4.8. |
| 4.x standard (GDScript-only) | Not supported | — | Tracked in [#27](https://github.com/sighmonk/godot-agent-play/issues/27). |
| 3.x (legacy Mono) | Not supported | — | Different engine module and API. |

The addon source compiles inside your game project, so use the `Godot.NET.Sdk` version matching
your engine (`4.7.x` for Godot 4.7 with `net8.0` or newer, `4.8.0` for Godot 4.8 with `net10.0`).
This repository pins `Godot.NET.Sdk` `4.8.0` and `net10.0` in its csproj files; its CI compatibility
matrix retargets a checkout to `4.7.2` and `net8.0` before building and running the fixture.

## The adapter boundary

`IAgentPlayAdapter` lives in `addons/agent_play/Core/AgentPlayAdapter.cs`:

```csharp
public interface IAgentPlayAdapter
{
    AgentPlayManifest Manifest { get; }
    bool IsRunActive { get; }
    bool IsRunRunning { get; }
    void StartRun(ulong seed);
    void StopRun();
    void ReleaseInputs();
    string NormalizeAction(string actionJson);
    void ApplyAction(string normalizedActionJson);
    AgentPlayObservation Observe(long tick);
    IAgentPlayPolicy CreatePolicy(string name, string? optionsJson);
}
```

`IAgentPlayPolicy.Decide(AgentPlayObservation observation)` returns the next action JSON object.
Everything else is host code.

### Lifecycle contract

- **`StartRun(seed)`** resets all gameplay state deterministically for the seed and makes
  `IsRunActive` true. Set `IsRunRunning` true when the run accepts gameplay ticks (for example a
  `Running` state). The harness pauses the scene tree between calls, so `StartRun` runs while the
  tree is paused and its game nodes may be paused.
- **`StopRun()`** tears down the active run and releases injected inputs. The harness calls it on
  `reset`, on `replay_verify`, on bridge shutdown and when a run is stopped.
- **`ReleaseInputs()`** is idempotent and clears any pressed inputs / edge-trigger state between
  steps and on stop. The harness calls it while idle.
- **`IsRunRunning`** is the harness pause gate. While it is false the harness keeps the tree paused
  and `run_until` reports the run as halted (`outcome: "halted"`). If a game pauses itself by
  toggling this state, resume by making it true again through the next action.
- **`NormalizeAction(actionJson)`** validates one action JSON object and returns canonical JSON
  (fixed key order, normalized numbers, defaults filled in). Throw `FormatException` or
  `ArgumentException` with a user-facing message for invalid input. The bridge passes normalized
  actions back to `ApplyAction`, stores them in the replay and re-normalizes replay inputs during
  `replay_verify`, so normalization must be idempotent.
- **`ApplyAction(normalized)`** runs on the harness before the tick's physics frame and must not
  advance simulation state itself; gameplay nodes advance in their own `_PhysicsProcess` during the
  resulting fixed tick. Edge-triggered inputs such as a pause toggle belong here, using a
  previous-action flag that `ReleaseInputs` clears.
- **`Observe(tick)`** returns canonical observation JSON plus the exact metric names declared in the
  manifest. Call it at tick 0 after `StartRun`, then at the start of the physics frame after each
  applied tick. It must be a pure read of current state.
- **`CreatePolicy(name, optionsJson)`** resolves the named policy with optional raw JSON options
  (an object or null). Reject unknown or invalid options with a `FormatException` or
  `ArgumentException`.

### Timing and ordering

- `AgentPlayHarness` is a `Node` with `ProcessMode.Always`. On `Configure(adapter)` it reparents a
  `Node` adapter under itself, so the harness processes before the adapter and gameplay descendants
  in tree order.
- Make the adapter node (and its simulation descendants) `Pausable` so waiting between steps never
  advances the simulation. Do not use `Always` for gameplay nodes.
- Each harness step applies one normalized action, unpauses the tree when `IsRunRunning` is true,
  lets the fixed physics tick run, then captures the observation at the start of the next physics
  frame. `StepAsync` completes after that capture.
- The tree is paused while idle. Start/stop saves and restores the pause state that was active before
  `Start`.
- Godot physics flushes overlapping `Area3D` callbacks before the node `_PhysicsProcess` phase. If
  your rules resolve competing hits, area damage or target selection, collect candidates and resolve
  them at `SceneTree.PhysicsFrame` (or equivalent deterministic point) with stable tie-breakers
  (combat order, sequence number, scene path) so replay results do not depend on physics overlap
  order.
- If gameplay also advances in `_Process` or `SceneTreeTimer`s (session clocks, spawn timers, AI
  state, pickups), launch the bridge with a fixed process step by passing
  `--godot-arg=--fixed-fps --godot-arg=60` to the server (or `--fixed-fps 60` before the scene path
  for a headless runner). Without it process deltas follow wall-clock frame pacing and replay
  verification can diverge even when physics ticks are fixed; prefer moving gameplay timing into
  `_PhysicsProcess` or an injected tick clock where practical.

## Manifest

`AgentPlayManifest` tells the bridge, MCP server and condition parser what the game supports:

- `name`, `description`, `protocolVersion` (must be `1`), `observationSchemaVersion` (positive,
  owned by your adapter), `actionSchemaJson` and `observationSchemaJson` (JSON schema objects),
  `defaultPolicy` (nullable, must exist in `policies`).
- `Metrics`: unique identifier names (letters, digits, underscore; `and`/`or` reserved) with
  `Number` or `Text` kind and a description. Observation numbers/texts must provide every declared
  metric.
- `Policies`: unique names, description and optional `OptionsSchemaJson` object schema.
- `Scenarios`: unique ids, description, seed, policy, condition, `timeoutMs` (100–60000) and optional
  `OptionsJson` object. Conditions are parsed and validated at bridge startup.

`AgentPlayManifestValidator.Validate` runs in the bridge before readiness, and the MCP server
validates the serialized manifest again before building tools.

### Reference manifest

`Fixture/FixtureAdapter.cs` declares:

| Metric | Kind | Meaning |
| --- | --- | --- |
| `state` | text | `Running` or `Paused` |
| `tick` | number | Harness tick of the observation |
| `time` | number | Simulated seconds elapsed while running |
| `kills` | number | Enemies defeated |
| `enemyHealth` | number | Current enemy health |
| `distance` | number | Player-to-enemy distance |

Policies are `chase_attack` (option `stopDistance`, default `0.5`) and `idle`; scenarios are
`idle-2s` and `first-kill`.

## Conditions

Conditions are boolean expressions over manifest metrics:

- Number metrics support `==`, `!=`, `<`, `<=`, `>`, `>=` with invariant-culture numbers.
- Text metrics support `==` and `!=` with a bare or quoted value (case-insensitive).
- `and` binds tighter than `or`; parentheses group; keywords and metric names are
  case-insensitive; nesting depth is limited to 32.
- A missing metric in an observation or unknown metric/operator in a condition is an error, not a
  silent false.

Examples: `"time >= 2 or state != \"Running\""`, `"kills >= 3 and enemyHealth <= 0"`.

## Installing and updating

Pick one distribution method so the addon version stays pinned:

- **Installer copy:** copy the addon from a checked-out release of this repository with
  `node mcp-server/bin/godot-agent-play.js install-addon <project>` (or `godot-agent-play
  install-addon <project>` when the CLI is on `PATH`). Use `--force` to replace an existing copy.
  Commit the resulting `addons/agent_play/` in your game repository or track it through your
  dependency mechanism.
- **Submodule/subtree:** add this repository as a git submodule or vendor copy at a pinned
  tag/commit and expose `addons/agent_play` in your project (or copy it into your `addons/`
  folder); update the pin deliberately and re-run the bridge checks.

Do not mix an addon version with an incompatible MCP server protocol version: update both from the
same repository revision and confirm the bridge handshake reports the expected `protocolVersion`
(currently `1`). After updating, rebuild, run your sandbox/runner checks and `list_scenarios` +
one replay save/load through the MCP server.

## Authoring the bridge scene

Do not create or edit `.tscn` files by hand; Godot owns scenes. In the Godot editor:

1. Copy the addon into your project (from this repository run
   `node mcp-server/bin/godot-agent-play.js install-addon <project>`, or `godot-agent-play
   install-addon <project>` when the CLI is installed; use `--force` to replace an existing copy).
   The repository is not published to the npm registry yet, so the CLI is run from a checkout.
2. Create a new scene whose root is a `Node` and attach
   `res://addons/agent_play/Godot/AgentPlayBridge.cs` (you can set `_adapterPath` or use a direct
   child adapter).
3. Add a child `Node` implementing `IAgentPlayAdapter` and attach your adapter script. The bridge
   finds the first direct child implementing the interface, reparents it under the harness and
   validates its manifest in `_Ready`.
4. Save the scene (for example `res://AgentPlay/Bridge.tscn`). See `Fixture/FixtureBridge.tscn`
   for the reference layout.
5. Build the project with `dotnet build` so the C# types load, then pass
   `--bridge-scene res://AgentPlay/Bridge.tscn` (or `AGENT_PLAY_BRIDGE_SCENE`) to the MCP server.

The bridge reads JSON commands from stdin, writes `@agent-play <json>` lines to stdout and ignores
other stdout lines as game logs. The first line is the readiness handshake. See
[protocol.md](protocol.md) for shapes and errors.

## Headless runner scenes

`AgentPlayRunner` (`addons/agent_play/Godot/AgentPlayRunner.cs`) is a Node script for CI and local
checks. Author a scene with the runner as root and your adapter as a direct child (see
`Fixture/FixtureRunner.tscn`), then run:

```powershell
godot --headless --path . res://AgentPlay/Runner.tscn -- --scenario=first-kill
godot --headless --path . res://AgentPlay/Runner.tscn -- --seed=7 --policy=chase_attack --options={"stopDistance":0.5} --until="kills >= 1" --ticks=600
```

Arguments are `--seed=<uint64>`, `--scenario=<id>`, `--policy=<name>`, `--options=<json>`,
`--until=<condition>` and `--ticks=<n>`; explicit arguments override scenario values. The runner
prints `OBS <observation json>` per captured observation, then `DONE ...` and exits 0, or prints
`FAIL <message>` and exits 1 (including when a condition is not reached within the tick budget).

## Fixture sandbox

`Fixture/FixtureSandbox.cs` (scene `Fixture/FixtureSandbox.tscn`) checks seeded determinism, action
normalization, pause/resume, batch vs single stepping parity, 10 repeated runs with identical
canonical traces, scenario execution, condition evaluation and replay build/verify without the MCP
server:

```powershell
godot --headless --path . res://Fixture/FixtureSandbox.tscn
```

It prints `[FixtureSandbox] PASS ...` and exits 0, or `[FixtureSandbox] FAIL ...` and exits 1.

## Keeping tooling out of exports

The addon, bridge scenes, adapter scripts and replay files are development-only:

1. In the Godot editor export preset, exclude `addons/agent_play/*`, your bridge/runner scenes and
   any adapter scripts.
2. Add an export-only compile exclusion to your `.csproj` so the addon is not compiled into
   exported assemblies:

   ```xml
   <ItemGroup>
     <Compile Remove="addons/agent_play/**/*.cs"
              Condition="'$(Configuration)' == 'ExportDebug' or '$(Configuration)' == 'ExportRelease'" />
   </ItemGroup>
   ```

3. Keep `.agent-play/` (or your `--replays-dir`) in `.gitignore` as local state.
4. Do not load the bridge or adapter in your shipped main scene.

`AgentPlayRunner` also compiles into Debug builds; keep it out of exported scenes and builds as
above (it only runs when its scene is explicitly launched).

## Limitations and tips

- Conditions are statically checked against the manifest at startup and on each `run_until`; keep
  metric names stable when scenarios reference them.
- `run_until` real-time timeout bounds wall-clock time; the bridge also caps ticks using the
  project's fixed physics rate, so a slow machine cannot run unbounded ticks.
- Save replays after reset (or verify they include the reset's actions); the replay stores the
  actions applied since the last reset.
- The observation `tick` is the harness tick; if a pause action consumes a tick without a simulation
  step, `time` may stay unchanged while `tick` advances.
- Keep canonical JSON formatting stable (fixed key order, rounded numbers, invariant culture) so
  replay comparisons stay byte-identical across platforms.
