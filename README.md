# godot-agent-play

Deterministic headless agent play, scripted policies and replay verification for Godot 4 games,
exposed over MCP (Model Context Protocol). Works with standard Godot and Godot .NET builds.

`godot-agent-play` lets an AI agent or a test harness drive a Godot game without a window: start a
seeded run, step fixed physics ticks with explicit actions, drive scripted policies until a condition
holds, capture canonical observations and verify deterministic replays byte-for-byte. Game rules stay
in a game-owned GDScript adapter; the harness, bridge, condition parser, replay format and MCP server
are generic.

The in-engine runtime is GDScript (Godot 4.3+) and ships in **two launch modes from one source**:

- **Default: no-addon runtime.** The MCP server launches the runtime bundled in the package outside
  your project with `--script`. Nothing is copied into the game and nothing is committed to the
  game repository; only a small adapter script lives under `res://AgentPlay/`.
- **Optional: addon mode.** `install-addon` copies the same GDScript files into
  `res://addons/agent_play/` and the server pins them with `--runtime` (or an editor-authored bridge
  scene uses `agent_play_bridge.gd`).

## Features

- **Game-owned GDScript adapter contract** (duck-typed methods, no base class): start/stop seeded
  runs, normalize actions, apply one action per fixed tick, capture canonical observation JSON plus
  condition metrics, and resolve policies.
- **Headless harness and bridge** (`addons/agent_play/*.gd`): freezes the scene tree between calls,
  processes the harness before gameplay nodes, and speaks a line protocol over stdin/stdout.
- **Local MCP server** (`mcp-server`): stdio JSON-RPC server with `reset`, `observe`, `step`,
  `run_until`, `list_scenarios`, `save_replay` and `load_replay`, with tool schemas generated from
  the adapter manifest.
- **Deterministic replay format** (`schemaVersion: 1`): seed, normalized per-tick actions and the
  canonical observation trace for every tick; `load_replay` replays and compares byte-for-byte.
- **Determinism guardrails**: the harness/bridge audits the adapter subtree at startup (process
  modes, `Engine.time_scale`, fixed FPS and physics ticks, `_process` gameplay, impure `observe` and
  paused-state mutation heuristics), supports strict mode (`--strict-audit` /
  `AGENT_PLAY_STRICT_AUDIT=1`), and ships `godot-agent-play verify-replay <name|path> --repeat N
  [--realtime]` for repeated fast/real-time replay stress checks in CI.
- **Reference fixture** (`Fixture/`): a tiny deterministic arena with movement, attack, pause,
  policies, scenarios, deliberate audit-trap fixtures and a headless sandbox that exercises the
  full contract.

Live windowed checks (screenshots, mouse/keyboard UI input) are intentionally out of scope. Use a
runtime MCP such as `godot-mcp-runtime` for visual checks and this tool for deterministic simulation
play and regression.

## Demo

![godot-agent-play fixture MCP flow](docs/media/agent-play-fixture-flow.gif)

The reference fixture driven over stdio MCP by `node mcp-server/examples/demo-flow.mjs`: list
scenarios, reset, observe, run `first-kill`, save the replay and verify it byte-for-byte.

More media and reproduction commands are in [docs/media/README.md](docs/media/README.md).

## Requirements

| Component | Version |
| --- | --- |
| Godot | 4.3 minimum; 4.8 primary. Standard or .NET build; on Windows use the console executable for headless output |
| Node.js | 22 or newer (22 and 24 are tested) |

No .NET SDK is required: the runtime is GDScript and is not compiled.

## Compatibility

| Godot | Status | Notes |
| --- | --- | --- |
| 4.8.x standard or .NET | Supported (primary) | `Build & Test` runs 4.8.0 standard with Node 22; the compatibility matrix also runs 4.8.0 standard with Node 24 and 4.8.0 .NET with Node 22. |
| 4.3.x – 4.7.x standard or .NET | Supported | 4.3 is the minimum floor and runs in CI (4.3.0 standard, Node 22 and 24). 4.4–4.7 are above the floor but not in CI; report issues with the compatibility form. |
| 4.2.x and older 4.x | Not supported | Below the floor; the stdio bridge requires piped stdin support that Godot 4.2 lacks on Windows, so it rejects engines older than 4.3 with a clear error. |
| 3.x (legacy Mono) | Not supported | Different engine module and API. |

## Repository layout

| Path | Contents |
| --- | --- |
| `addons/agent_play/` | GDScript runtime: protocol/JSON/condition/manifest/replay helpers, `agent_play_harness.gd`, `agent_play_bridge.gd`, `agent_play_runner.gd` and the `*_main.gd` launchers |
| `Fixture/` | Reference adapter (`FixtureAdapter.gd`) and headless self-check (`FixtureSandbox.gd`) |
| `mcp-server/` | Dependency-free Node MCP stdio server, CLI, `examples/demo-flow.mjs` and tests |
| `docs/` | [Adapting your game](docs/adapting.md), [MCP clients](docs/clients.md), [protocol](docs/protocol.md), [security](docs/security.md), [demo media](docs/media/README.md) |
| [AGENTS.md](AGENTS.md) | Instructions for AI agents and contributors: stack, verification commands, invariants, Git workflow |

## Quick start

```powershell
godot --headless --path . --import
godot --headless --path . --script res://Fixture/FixtureSandbox.gd
godot --headless --path . --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://Fixture/FixtureAdapter.gd --scenario=first-kill
node mcp-server/bin/godot-agent-play.js --project . --adapter res://Fixture/FixtureAdapter.gd
```

The last command starts the MCP server over stdio (it waits for JSON-RPC input). Example MCP client
configuration for your own game:

```json
{
  "mcpServers": {
    "godot-agent-play": {
      "command": "node",
      "args": [
        "C:/path/to/godot-agent-play/mcp-server/bin/godot-agent-play.js",
        "--project",
        "C:/path/to/your/game",
        "--adapter",
        "res://AgentPlay/GameAdapter.gd"
      ]
    }
  }
}
```

`--godot <path>` overrides the Godot executable; otherwise `GODOT_BIN`, `GODOT_PATH`, `GODOT`, the
common Windows console path and `godot` on `PATH` are tried in order. `--godot-arg <arg>` (repeatable,
also `--godot-arg=<arg>`) inserts extra engine arguments before the bridge, for example
`--godot-arg=--fixed-fps --godot-arg=60` when the game also ticks timers or gameplay logic in
`_Process` and needs a fixed process step for deterministic replays. `--strict-audit` (or
`AGENT_PLAY_STRICT_AUDIT=1`) makes the bridge refuse to start when the determinism audit reports
warnings.

The MCP server is not published to npm yet; run it from a checkout or a release artifact once one is
published. Copy-paste configs for VS Code Copilot, Claude Code, Claude Desktop, Codex CLI, Cursor,
Windsurf, Cline and generic stdio clients are in [docs/clients.md](docs/clients.md). Run
`node mcp-server/bin/godot-agent-play.js config --client <name> --project <dir> --adapter <res://...>`
to print a ready-to-paste config with absolute, correctly escaped paths.

## Launch modes

Both modes run the same GDScript files in `addons/agent_play/`.

| Mode | Command | When to use |
| --- | --- | --- |
| No-addon runtime (default) | `godot-agent-play --project <dir> --adapter res://AgentPlay/GameAdapter.gd` | Recommended. The server runs `<package>/addons/agent_play/agent_play_bridge_main.gd` with `--script`, so the project contains only your adapter script. |
| Addon runtime | `godot-agent-play install-addon <dir>` then `--project <dir> --adapter res://AgentPlay/GameAdapter.gd --runtime res://addons/agent_play/agent_play_bridge_main.gd` | Pins the runtime to a copy tracked with the game, for example with submodules or strict reproducibility. |
| Editor bridge scene | `--project <dir> --bridge-scene res://AgentPlay/Bridge.tscn` | Optional scene authored in the Godot editor: root `Node` with `res://addons/agent_play/agent_play_bridge.gd` and a child adapter node. Mutually exclusive with `--adapter`. |

Environment variables `AGENT_PLAY_ADAPTER`, `AGENT_PLAY_RUNTIME` and `AGENT_PLAY_BRIDGE_SCENE` supply
the same values as the corresponding flags.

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

1. Generate a standalone GDScript adapter scaffold (no addon installation required):

   ```powershell
   node mcp-server/bin/godot-agent-play.js init-adapter C:\path\to\your\game --name MyGameAdapter
   ```

   This writes `AgentPlay/MyGameAdapter.gd` and `AgentPlay/README.md`. The adapter owns the manifest,
   action normalization, observation JSON, metrics and policies, with TODOs for your game rules. The
   command also supports `--force` to replace generated files.

2. Point the MCP server at the adapter and run it with the bundled no-addon runtime:

   ```powershell
   node mcp-server/bin/godot-agent-play.js --project C:\path\to\your\game --adapter res://AgentPlay/MyGameAdapter.gd
   ```

   See [docs/adapting.md](docs/adapting.md) for the adapter contract, the two launch paths, target
   ordering and determinism rules, and [docs/clients.md](docs/clients.md) for MCP client configs.

3. Optional: if you prefer the addon inside the project, run
   `install-addon C:\path\to\your\game`, add
   `--runtime res://addons/agent_play/agent_play_bridge_main.gd`, or author a bridge scene in the
   Godot editor and use `--bridge-scene` (the generated `AgentPlay/README.md` has the exact steps).

4. Keep the tooling out of exported games: exclude `AgentPlay/*`, `addons/agent_play/*` and any
   bridge scene in the export preset, and keep `.agent-play/` local.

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
- The harness/bridge determinism audit reports sorted warnings for misconfigured adapter subtrees
  (`PROCESS_MODE_ALWAYS`, non-`Pausable` adapter, `_process` gameplay without a fixed step,
  suspicious `Engine.time_scale`/physics rate/fixed FPS, impure `observe`, state changes while
  paused). The MCP server prints startup warnings to stderr; `--strict-audit` or
  `AGENT_PLAY_STRICT_AUDIT=1` turns warnings into a bridge startup failure. See
  [docs/adapting.md](docs/adapting.md#determinism-audit) for the codes, fixes and the deterministic
  ordering checklist.
- Stress-check a saved replay from the CLI or CI:

  ```powershell
  node mcp-server/bin/godot-agent-play.js verify-replay first-kill --project C:\path\to\game --adapter res://AgentPlay/GameAdapter.gd --repeat 10
  node mcp-server/bin/godot-agent-play.js verify-replay C:\path\to\game\.agent-play\replays\first-kill.json --project C:\path\to\game --adapter res://AgentPlay/GameAdapter.gd --realtime
  ```

  Default fast mode adds `--fixed-fps 60`; `--realtime` uses real-time 60 Hz physics pacing. Both
  must reproduce the saved bytes; exit codes are `0` pass, `1` usage/IO/bridge/strict-audit error
  and `2` mismatch (reported as `FAIL verify-replay ...` with the first differing tick, expected
  and actual JSON). See [docs/adapting.md](docs/adapting.md#replay-stability-check) and
  [docs/protocol.md](docs/protocol.md#determinism-audit-and-verify-replay).

## Development

```powershell
godot --headless --path . --import
godot --headless --path . --script res://Fixture/FixtureSandbox.gd
godot --headless --path . --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://Fixture/FixtureAdapter.gd --scenario=idle-2s
godot --headless --path . --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://Fixture/FixtureAdapter.gd --scenario=first-kill
node --test mcp-server/test/unit.test.mjs
node --test mcp-server/test/integration.test.mjs
```

`mcp-server/test/integration.test.mjs` spawns Godot against the fixture adapter, so it needs a
working Godot 4.3+ executable.

CI runs the Godot import, the fixture sandbox, both fixture runner scenarios and the Node unit and
MCP integration tests in the required `Build & Test` job (Godot 4.8.0 standard, Node 22). The
`Compatibility` matrix repeats them for Godot 4.8.0 standard with Node 24, Godot 4.8.0 .NET with
Node 22, and Godot 4.3.0 standard with Node 22 and Node 24.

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
