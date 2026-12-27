# godot-agent-play

Deterministic headless agent play, scripted policies and replay verification for Godot 4 .NET games,
exposed over MCP (Model Context Protocol).

`godot-agent-play` lets an AI agent or a test harness drive a Godot game without a window: start a
seeded run, step fixed physics ticks with explicit actions, drive scripted policies until a condition
holds, capture canonical observations and verify deterministic replays byte-for-byte. Game rules stay
in a game-owned adapter; the harness, bridge, condition parser, replay format and MCP server are
generic.

## Features

- **Game-owned adapter boundary** (`IAgentPlayAdapter`): start/stop seeded runs, normalize actions,
  apply one action per fixed tick, capture canonical observation JSON plus condition metrics, and
  resolve policies.
- **Headless harness and bridge** (`addons/agent_play/Godot`): freezes the scene tree between calls,
  processes the harness before gameplay nodes, and speaks a line protocol over stdin/stdout.
- **Local MCP server** (`mcp-server`): stdio JSON-RPC server with `reset`, `observe`, `step`,
  `run_until`, `list_scenarios`, `save_replay` and `load_replay`, with tool schemas generated from
  the adapter manifest.
- **Deterministic replay format** (`schemaVersion: 1`): seed, normalized per-tick actions and the
  canonical observation trace for every tick; `load_replay` replays and compares byte-for-byte.
- **Reference fixture** (`Fixture/`): a tiny deterministic arena with movement, attack, pause,
  policies, scenarios and a headless sandbox that exercises the full contract.

Live windowed checks (screenshots, mouse/keyboard UI input) are intentionally out of scope. Use a
runtime MCP such as `godot-mcp-runtime` for visual checks and this tool for deterministic simulation
play and regression.

## Demo

![godot-agent-play fixture MCP flow](docs/media/agent-play-fixture-flow.gif)

The reference fixture driven over stdio MCP by `node mcp-server/examples/demo-flow.mjs`: list
scenarios, reset, observe, run `first-kill`, save the replay and verify it byte-for-byte.

![ai-director-demo chase-15s scenario captured with AgentPlayRunner](docs/media/ai-director-demo-chase.gif)

The `chase-15s` scenario (seed `111111`, `chase_shoot` policy) in the open-source
[`ai-director-demo`](https://github.com/sighmonk/ai-director-demo) consumer: 15 simulated seconds
driven by the adapter, 4 kills and 20 damage taken. The clip is rendered with Godot Movie Maker at
`--fixed-fps 60`; the gameplay runs headless through the same runner scene and MCP bridge.

More media (MP4, before/after stills, MCP tool schemas) and exact capture/reproduction commands are
in [docs/media/README.md](docs/media/README.md).

## Requirements

| Component | Version |
| --- | --- |
| Godot | 4.8.x .NET (primary) or 4.7.x .NET (compatibility); use the console executable on Windows for headless output |
| .NET SDK | 10 for Godot 4.8 projects; 8 or newer for Godot 4.7 projects |
| Node.js | 22 or newer (22 and 24 are tested) |

## Compatibility

| Godot | Status | .NET target | Notes |
| --- | --- | --- | --- |
| 4.8.x .NET | Supported (primary) | `net10.0` | Matches `Godot.NET.Sdk` `4.8.0`; `Build & Test` runs 4.8.0 with .NET 10 and Node 22, the compatibility matrix also runs Node 24. |
| 4.7.x .NET | Supported | `net8.0` | The compatibility matrix runs 4.7.2 with .NET 8 and Node 22 and 24. |
| 4.6.x and older 4.x .NET | Not supported | — | Untested; use Godot 4.7 or 4.8. |
| 4.x standard (GDScript-only) | Not supported | — | The addon is C# and cannot load in builds without .NET; tracked in [#27](https://github.com/sighmonk/godot-agent-play/issues/27). |
| 3.x (legacy Mono) | Not supported | — | Different engine module and API. |

The addon source is compiled inside your game project, so use the `Godot.NET.Sdk` version that
matches your engine: `4.7.x` with a Godot 4.7 project and `net8.0` (or newer), `4.8.0` with a
Godot 4.8 project and `net10.0`. This repository pins `Godot.NET.Sdk` `4.8.0` and `net10.0` in its
csproj files; the CI compatibility jobs retarget a checkout to `4.7.2` and `net8.0` before building.

## Repository layout

| Path | Contents |
| --- | --- |
| `addons/agent_play/Core/` | Pure C# protocol constants, manifest, observation, condition parser and replay format |
| `addons/agent_play/Godot/` | `AgentPlayHarness`, `AgentPlayBridge`, `AgentPlayRunner` |
| `Fixture/` | Reference adapter, bridge/runner/sandbox scenes and `FixtureSandbox.cs` |
| `mcp-server/` | Dependency-free Node MCP stdio server, CLI, `examples/demo-flow.mjs` and tests |
| `Tests/AgentPlay.Tests/` | xUnit tests for core rules (manifest, conditions, replay format) |
| `docs/` | [Adapting your game](docs/adapting.md), [MCP clients](docs/clients.md), [protocol](docs/protocol.md), [security](docs/security.md), [demo media](docs/media/README.md) |
| [AGENTS.md](AGENTS.md) | Instructions for AI agents and contributors: stack, verification commands, invariants, Git workflow |

## Quick start

```powershell
dotnet build Godot.AgentPlay.sln --nologo
godot --headless --path . --import
godot --headless --path . res://Fixture/FixtureSandbox.tscn
godot --headless --path . res://Fixture/FixtureRunner.tscn -- --scenario=first-kill
node mcp-server/bin/godot-agent-play.js --project . --bridge-scene res://Fixture/FixtureBridge.tscn
```

The last command starts the MCP server over stdio (it waits for JSON-RPC input). Example MCP client
configuration:

```json
{
  "mcpServers": {
    "godot-agent-play": {
      "command": "node",
      "args": [
        "C:/path/to/godot-agent-play/mcp-server/bin/godot-agent-play.js",
        "--project",
        "C:/path/to/your/game",
        "--bridge-scene",
        "res://Path/To/YourBridge.tscn"
      ]
    }
  }
}
```

`--godot <path>` overrides the Godot executable; otherwise `GODOT_BIN`, `GODOT_PATH`, `GODOT`, the
common Windows console path and `godot` on `PATH` are tried in order. `--godot-arg <arg>` (repeatable,
also `--godot-arg=<arg>`) inserts extra engine arguments before the bridge scene, for example
`--godot-arg=--fixed-fps --godot-arg=60` when the game also ticks timers or gameplay logic in
`_Process` and needs a fixed process step for deterministic replays.

The MCP server is not published to npm yet; run it from a checkout or a release artifact once one is
published. Copy-paste configs for VS Code Copilot, Claude Code, Claude Desktop, Codex CLI, Cursor,
Windsurf, Cline and generic stdio clients are in [docs/clients.md](docs/clients.md). Run
`node mcp-server/bin/godot-agent-play.js config --client <name> --project <dir> --bridge-scene <res://...>`
to print a ready-to-paste config with absolute, correctly escaped paths.

## MCP tools

The manifest declared by the adapter drives the tool schemas and descriptions:

| Tool | Purpose |
| --- | --- |
| `reset` | Start a fresh seeded run and return the tick-0 observation. |
| `observe` | Read the latest observation without advancing the simulation. |
| `step` | Advance fixed ticks with one repeated action or a per-tick action array; optional per-tick trace. |
| `run_until` | Drive an adapter policy until a condition holds, the run halts or a timeout elapses. |
| `list_scenarios` | List deterministic scenarios declared by the adapter (seed, policy, condition, timeout). |
| `save_replay` | Save the active run as a deterministic replay in the replays directory. |
| `load_replay` | Replay a saved file and compare every observation byte-for-byte. |

See [docs/protocol.md](docs/protocol.md) for the bridge line protocol, condition language, limits,
replay format and versioning.

## Using it in your game

1. Copy the addon into your project:

   ```powershell
   node mcp-server/bin/godot-agent-play.js install-addon C:\path\to\your\game
   ```

   The command also supports `--force` to replace an existing copy.

2. Generate a compiling adapter skeleton and editor steps:

   ```powershell
   node mcp-server/bin/godot-agent-play.js init-adapter C:\path\to\your\game --name MyGameAdapter
   ```

   This writes `AgentPlay/MyGameAdapter*.cs` with TODOs, a manifest, canonical action helpers and
   `AgentPlay/README.md`. Replace the TODOs with your own game rules and keep the manifest in sync.
   See [docs/adapting.md](docs/adapting.md#scaffolding-an-adapter) and the
   [`ai-director-demo` walkthrough](docs/adapting.md#adapting-a-real-game-ai-director-demo-walkthrough).
3. Author a bridge scene in the Godot editor: a root node with
   `res://addons/agent_play/Godot/AgentPlayBridge.cs` and a child adapter node, saved as
   `res://AgentPlay/Bridge.tscn` (the generated `AgentPlay/README.md` has the exact steps). Build the
   project and point the MCP server at the bridge scene (use the generated configs in
   [docs/clients.md](docs/clients.md) for your MCP client).
4. Keep the tooling out of exported games: exclude `addons/agent_play/*`, `AgentPlay/*`, your
   bridge scene and adapter scripts in export presets, and add the export-only compile exclusion
   shown in [docs/adapting.md](docs/adapting.md#keeping-tooling-out-of-exports).

## Determinism

- Runs are driven by a seed and fixed physics ticks at the project's fixed physics rate; the scene
  tree is paused between calls and while the adapter reports a non-running state.
- The harness processes before the adapter and its gameplay descendants, and applies actions before
  that tick's physics frame.
- Simulation code must not use wall-clock time, unseeded randomness or frame delta for gameplay
  rules. Capture contacts and queued events at a deterministic point (for example
  `SceneTree.PhysicsFrame`) and use stable tie-breakers when several objects compete for the same
  target.
- Actions are canonicalized by the adapter before they enter the replay, and observations are
  compared as canonical strings, so non-deterministic formatting or ordering shows up as a replay
  difference.

## Development

```powershell
dotnet build Godot.AgentPlay.sln --nologo
dotnet format Godot.AgentPlay.sln --verify-no-changes
dotnet test Godot.AgentPlay.sln --nologo
node --test mcp-server/test/unit.test.mjs
node --test mcp-server/test/integration.test.mjs
```

CI runs the build, format check, xUnit tests, the headless fixture sandbox, both fixture scenarios
and the Node unit and MCP integration tests in the required `Build & Test` job, plus a
`Compatibility` matrix covering Godot 4.7.2 with .NET 8 (`net8.0`) and Node 22/24, and Godot 4.8.0
with Node 24.

Changes follow the issue -> branch -> PR -> squash merge to main workflow described in
[AGENTS.md](AGENTS.md); `main` requires a green CI run before merging.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, verification
commands and the issue -> branch -> PR -> squash merge workflow, [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
for community expectations and [SECURITY.md](SECURITY.md) to report vulnerabilities privately.

## Security

This is local development tooling. Do not ship the addon, bridge scenes, MCP server or replay files
in exported games, and do not expose the stdio server to untrusted networks. See
[docs/security.md](docs/security.md) for the threat model and [SECURITY.md](SECURITY.md) for private
vulnerability reporting.

## Versioning

`protocolVersion` is `1`, the replay `schemaVersion` is `1` and the observation schema version is
owned and bumped by each adapter. The bridge and MCP server refuse mismatched protocol versions;
see [docs/protocol.md](docs/protocol.md#versioning).

## License

MIT — see [LICENSE](LICENSE).
