<p align="center">
  <img src="addons/agent_play/icon.svg" alt="Godot Agent Play icon" width="96" valign="middle">
  &nbsp;&nbsp;
  <img src="docs/media/godot-logo.svg" alt="Godot Engine logo" width="240" valign="middle">
</p>

<h1 align="center">Godot Agent Play</h1>

<p align="center">
  <strong>Deterministic headless agent play, scripted policies and replay verification for Godot 4 games — exposed over MCP.</strong>
</p>

<p align="center">
  <a href="docs/adapting.md">Adapt your game</a> ·
  <a href="docs/clients.md">Connect an MCP client</a> ·
  <a href="docs/protocol.md">Protocol</a> ·
  <a href="docs/media/README.md">More demos</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src="docs/media/agent-play-fixture-flow.gif" alt="Terminal demo: driving the fixture over stdio MCP, saving a replay and verifying it byte-for-byte" width="820">
</p>

<p align="center">
  <em>The reference fixture driven over stdio MCP: list scenarios, run <code>first-kill</code>, save the replay and verify it byte-for-byte.</em>
</p>

<p align="center">
  <img src="docs/media/ai-director-demo-chase.gif" alt="Gameplay clip: an AI-directed character fighting in ai-director-demo" width="420">
</p>

<p align="center">
  <em>An AI director built on the same contract in <a href="https://github.com/sighmonk/ai-director-demo">ai-director-demo</a>.</em>
</p>

Godot Agent Play lets an AI agent or a test harness drive a Godot 4 game without a window: start a
seeded run, step fixed physics ticks with explicit actions, drive scripted policies until a
condition holds, capture canonical observations and verify deterministic replays byte-for-byte.

Game rules stay in a small game-owned GDScript adapter. The harness, bridge, condition parser,
replay format and local MCP server are generic and work the same for every game.

## What you get

- **One adapter contract** — a plain GDScript `Node` (duck-typed, no base class) owns the manifest,
  action normalization, observation JSON, metrics and policies.
- **Headless harness and bridge** — freeze the scene tree between calls, process the harness before
  gameplay nodes, step fixed physics ticks and speak a line protocol over stdin/stdout.
- **Local MCP server** — dependency-free Node 22+ stdio server exposing `reset`, `observe`, `step`,
  `run_until`, `list_scenarios`, `save_replay` and `load_replay`, with tool schemas generated from
  your manifest. Observations can expose pending modal `choices` (answered with an action `choice`
  by index or id so runs continue past level-up drafts), and `run_until` accepts a deterministic
  `maxTicks` tick budget alongside or instead of the wall-clock `timeoutMs` while reporting
  `ticksRun` and `elapsedMs`.
- **Deterministic replays** — self-describing `schemaVersion` 2 replays record adapter, protocol,
  observation-schema and manifest-hash metadata alongside the seed, normalized per-tick actions and
  canonical observation trace; `load_replay` checks the metadata and compares byte-for-byte, and
  `schemaVersion` 1 replays are still accepted.
- **Replay diff CLI** — `godot-agent-play replay-diff <a.json> <b.json>` reports metadata, seed,
  input and JSON-pointer field differences, optionally annotated with the adapter's observation
  schema.
- **Scenario batch runner** — `godot-agent-play test` runs manifest scenarios over one bridge and
  checks checked-in golden replays, with `--repeat`, `--update-golden`, JSON and JUnit reports.
- **Determinism guardrails** — the harness/bridge audits the adapter subtree at startup (process
  modes, `Engine.time_scale`, fixed FPS and physics ticks, `_process` gameplay, impure `observe`
  and paused-state mutation heuristics), supports strict mode (`--strict-audit` /
  `AGENT_PLAY_STRICT_AUDIT=1`), and ships `godot-agent-play verify-replay <name|path> --repeat N
  [--realtime]` for repeated fast/real-time replay stress checks in CI.
- **Two launch modes, one code base** — default no-addon runtime launched with `--script`, or an
  optional `addons/agent_play/` copy (or an editor-authored bridge scene).

Live windowed checks (screenshots, mouse and keyboard UI input) are intentionally out of scope. Use
a runtime MCP for visual checks and Godot Agent Play for deterministic simulation play and
regression.

## Quick start

Requirements: Godot 4.3 or newer (standard or .NET build, 4.8 primary; on Windows use the console
executable) and Node.js 22 or newer. No .NET SDK or addon installation is required.

Run the CLI published on npm without cloning the repository. Pin the release version (`X.Y.Z`, for
example `0.1.1`; see [Releases](#releases)) so the package matches the protocol and replay format
you tested against:

```powershell
npx -y godot-agent-play@X.Y.Z --version
npx -y godot-agent-play@X.Y.Z capabilities --json
npx -y godot-agent-play@X.Y.Z init --project C:\path\to\your\game --client copilot
```

`capabilities` prints the package version, protocol, runtime kind and supported runtime feature
identifiers (`choices`, `maxTicks`, `policyOptions`, `bundledRuntime`); the same manifest is in MCP
`initialize.capabilities.experimental["godot-agent-play"]`, `doctor` and the bridge ready
handshake. Consumers can check the identifiers they rely on before launching a run; see
[protocol versioning](docs/protocol.md#versioning).

Or install it globally with `npm install -g godot-agent-play@X.Y.Z` and use `godot-agent-play ...`.
To use the GDScript runtime from the editor, install **Agent Play: Test your game!** from the
[Godot Asset Store](https://store.godotengine.org/asset/sighmonk/agent-play/) (or import the
addon-only release archive; see [docs/asset-store.md](docs/asset-store.md)) and pair it with the
Node MCP server from npm or [Releases](https://github.com/sighmonk/godot-agent-play/releases).

This repository is the development path. From a checkout, run the same CLI with
`node mcp-server/bin/godot-agent-play.js`:

```powershell
godot --headless --path . --import
node mcp-server/examples/demo-flow.mjs
node mcp-server/bin/godot-agent-play.js test --project . --adapter res://Fixture/FixtureAdapter.gd --golden Fixture/golden
node mcp-server/bin/godot-agent-play.js --project . --adapter res://Fixture/FixtureAdapter.gd
```

The demo drives the reference fixture over MCP and verifies a replay byte-for-byte; the `test`
command runs all three fixture scenarios (including `first-draft`, which answers a level-up draft
under a `maxTicks` budget) against the checked-in golden replays. The last command starts the MCP
stdio server and waits for JSON-RPC input. Ready-to-paste configs for VS Code Copilot,
Claude Code, Claude Desktop, Codex CLI, Cursor, Windsurf, Cline and generic stdio clients are in
[docs/clients.md](docs/clients.md).

## Use it with your game

The commands below use `npx -y godot-agent-play@X.Y.Z`. Replace it with `godot-agent-play` after
`npm install -g godot-agent-play@X.Y.Z`, or with `node mcp-server/bin/godot-agent-play.js` when
running from a checkout.

```powershell
# 1. Generate a GDScript adapter scaffold with TODOs for your game rules
npx -y godot-agent-play@X.Y.Z init-adapter C:\path\to\your\game --name MyGameAdapter

# 2. Point the MCP server at your game and adapter (bundled no-addon runtime)
npx -y godot-agent-play@X.Y.Z --project C:\path\to\your\game --adapter res://AgentPlay/MyGameAdapter.gd

# 3. Or print a ready-to-paste MCP client config
npx -y godot-agent-play@X.Y.Z config --client copilot --project C:\path\to\your\game --adapter res://AgentPlay/MyGameAdapter.gd
```

`init` wraps the same scaffold and also writes the client snippet, the exact Godot editor steps
for a bridge scene and the `.agent-play/` gitignore entry. Check a setup with `doctor` (Node.js and
Godot versions, project/target files, addon manifest and checksums, a real bridge handshake and
manifest, replay directory, git-ignore and export warnings) and keep an installed addon pinned with
`update-addon`:

```powershell
npx -y godot-agent-play@X.Y.Z init --project C:\path\to\your\game --client copilot
npx -y godot-agent-play@X.Y.Z doctor --project C:\path\to\your\game --adapter res://AgentPlay/MyGameAdapter.gd
npx -y godot-agent-play@X.Y.Z update-addon C:\path\to\your\game --check
```

`doctor` exits non-zero on failures with concrete fixes; `init` supports `--force` and
`update-addon` supports `--check` and `--dry-run`. All three accept `--json`; the output contract,
offline version rules and bridge-scene editor steps are in
[docs/adapting.md](docs/adapting.md#doctor-diagnostics), and client snippet destinations are in
[docs/clients.md](docs/clients.md).

`--godot <path>` selects the Godot executable and repeatable `--godot-arg` forwards extra engine
flags (for example `--godot-arg=--fixed-fps --godot-arg=60` when gameplay also ticks in `_process`).
To pin the runtime inside the project, run `install-addon` (and later `update-addon`) and pass
`--runtime res://addons/agent_play/agent_play_bridge_main.gd`, or author a bridge scene in the Godot
editor and use `--bridge-scene`.

When a replay diverges or is rejected, `replay-diff` compares two replay files and prints metadata,
seed, input and JSON-pointer field differences, optionally annotated with the adapter's observation
schema; see [comparing replays](docs/protocol.md#comparing-replays).

For CI, `godot-agent-play test --project <game> --adapter res://AgentPlay/MyGameAdapter.gd --golden tests/golden`
runs every manifest scenario over one bridge and fails on gameplay drift, missing goldens or
unreached conditions; use `--update-golden` to refresh goldens for reached scenarios and
`--junit <file>` or `--json` for reports. See
[scenario regression in CI](docs/adapting.md#scenario-regression-in-ci) for options, the result
schema and a GitHub Actions recipe.

Misconfigured adapter subtrees are flagged by the determinism audit (sorted warnings in the bridge
ready handshake, stderr warnings in the MCP server, and `--strict-audit` /
`AGENT_PLAY_STRICT_AUDIT=1` to fail startup); see the audit warning codes and the deterministic
ordering checklist in [docs/adapting.md](docs/adapting.md#determinism-audit). Stress-check a saved
replay repeatedly with `npx -y godot-agent-play@X.Y.Z verify-replay <name|path> --repeat 10`
(fast mode adds `--fixed-fps 60`; add `--realtime` for real-time 60 Hz physics pacing; exit codes
`0` pass, `1` error, `2` mismatch); see
[replay stability check](docs/adapting.md#replay-stability-check).

## Releases

Pin a tagged release (SemVer) instead of tracking `main`. Replace `X.Y.Z` with the release version
(for example `0.1.1`). The package is published to npm as `godot-agent-play` with provenance, so
`npx -y godot-agent-play@X.Y.Z` and `npm install -g godot-agent-play@X.Y.Z` run exactly that pinned
version:

```powershell
npx -y godot-agent-play@X.Y.Z --version
npx -y godot-agent-play@X.Y.Z install-addon C:\path\to\your\game
```

To update, pin the new `X.Y.Z` in your commands or MCP client config and, if you installed the
addon, run `npx -y godot-agent-play@X.Y.Z update-addon <project>` from the new version (or
`install-addon <project> --force`); projects using the default no-addon runtime only change the
pinned version. Without npm, each release also attaches `godot-agent-play-vX.Y.Z.zip` (source
archive), the npm tarball `godot-agent-play-X.Y.Z.tgz`, the addon-only
`godot-agent-play-vX.Y.Z-asset-store.zip` for the Godot Asset Store and `SHA256SUMS.txt`. Download
the zip from the [Releases page](https://github.com/sighmonk/godot-agent-play/releases), unzip it to
a stable folder and point your MCP client at the extracted `mcp-server/bin/godot-agent-play.js`:

```powershell
node C:\tools\godot-agent-play-vX.Y.Z\mcp-server\bin\godot-agent-play.js --version
node C:\tools\godot-agent-play-vX.Y.Z\mcp-server\bin\godot-agent-play.js install-addon C:\path\to\your\game
```

See [Releases and versioning](docs/development.md#releases-and-versioning) for the version bump
checklist and release steps, and [protocol versioning](docs/protocol.md#versioning) for how package
SemVer relates to `protocolVersion`, replay `schemaVersion` (currently `2`; `1` is still readable)
and `observationSchemaVersion`.

## Documentation

| I want to… | Read |
| --- | --- |
| Adapt my game: adapter contract, manifest, policies, determinism audit and ordering checklist | [docs/adapting.md](docs/adapting.md) |
| Connect VS Code Copilot, Claude, Codex, Cursor, Windsurf, Cline and more | [docs/clients.md](docs/clients.md) |
| Understand the bridge protocol, conditions, replays, replay diffs, audit, verify-replay, limits and versioning | [docs/protocol.md](docs/protocol.md) |
| Run manifest scenarios and check golden replays in CI | [Scenario regression in CI](docs/adapting.md#scenario-regression-in-ci) |
| Measure throughput, latency and memory or use fast deterministic pacing | [Performance and benchmarking](docs/adapting.md#performance-and-benchmarking) |
| Pin, update or cut a tagged release; version bump checklist | [Releases and versioning](docs/development.md#releases-and-versioning) |
| Install the addon from the Godot Asset Store or prepare a store upload | [docs/asset-store.md](docs/asset-store.md) |
| See the demo media and how it was captured | [docs/media/README.md](docs/media/README.md) |
| Report a vulnerability or review the threat model | [SECURITY.md](SECURITY.md), [docs/security.md](docs/security.md) |
| Contribute, run tests or prepare a change | [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md) |

## Compatibility and security

Godot 4.3 or newer with standard or .NET builds (4.8 primary; Godot 4.2 and older or Godot 3.x are
rejected by the bridge) and Node.js 22 or newer. See
[supported Godot versions](docs/adapting.md#supported-godot-versions) for the full matrix.

This is local development tooling: do not ship the addon, bridge scripts or replay files in exported
games and do not expose the stdio server to untrusted networks. See
[docs/security.md](docs/security.md) and [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). The Godot logo in `docs/media/godot-logo.svg` is © 2017 Andrea Calabró, licensed
under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
