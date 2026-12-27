# Development

Detailed reference for AI coding agents and contributors working on `godot-agent-play` itself. For
the adapter contract see [adapting.md](adapting.md), for the bridge protocol see
[protocol.md](protocol.md) and for the contributor workflow see [CONTRIBUTING.md](../CONTRIBUTING.md).

## What this repository is

`godot-agent-play` provides deterministic headless agent play, scripted policies and replay
verification for Godot 4 games (standard or .NET builds), exposed over MCP. It is not a game: it is
a GDScript runtime (`addons/agent_play/`), an optional addon copy of the same files, and a
dependency-free Node.js MCP stdio server (`mcp-server/`). `Fixture/` is a small reference adapter
and sandbox that exercises the full contract.

The runtime has two launch paths from one GDScript source:

- **Default no-addon runtime.** The server launches the package copy of
  `addons/agent_play/agent_play_bridge_main.gd` with
  `godot --headless --path <project> --script <launcher> -- --adapter=<res://script>`. Nothing needs
  to be copied into the game project.
- **Optional addon mode.** `install-addon` copies `addons/agent_play/` into the project and the
  server pins it with `--runtime res://addons/agent_play/agent_play_bridge_main.gd` (or uses an
  editor-authored bridge scene via `--bridge-scene`).

| Path | Contents |
| --- | --- |
| `addons/agent_play/` | GDScript runtime: protocol/JSON/condition/manifest/replay helpers, `agent_play_harness.gd`, `agent_play_bridge.gd`, `agent_play_runner.gd` and the `*_main.gd` launchers |
| `Fixture/` | Reference adapter (`FixtureAdapter.gd`) and headless self-check (`FixtureSandbox.gd`) |
| `mcp-server/` | Node 22+ ESM MCP stdio server, CLI and tests. Uses only Node built-ins. |
| `docs/` | [Adapting your game](adapting.md), [MCP clients](clients.md), [protocol](protocol.md), [security](security.md), [demo media](media/README.md). Keep them in sync with behaviour and limits. |
| Contributor docs | [CONTRIBUTING.md](../CONTRIBUTING.md), [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md), [SECURITY.md](../SECURITY.md). |

## Requirements

| Component | Version |
| --- | --- |
| Godot | 4.3 minimum; 4.8 primary. Standard or .NET build (on Windows use the console executable) |
| Node.js | 22 or newer (22 and 24 are tested) |

No .NET SDK is required. Godot is not always on `PATH`. The MCP server resolves it from `GODOT_BIN`,
`GODOT_PATH`, `GODOT`, then `C:\Godot\4.8.0mono\Godot_v4.8-stable_mono_win64_console.exe` on
Windows, then `godot`. Set `GODOT_BIN` to the console executable when running Godot checks on
Windows.

Supported engines are Godot 4.3 or newer with standard and .NET builds; CI's `Build & Test` job
runs Godot 4.8.0 standard with Node 22, and the `Compatibility` matrix runs Godot 4.8.0 standard
with Node 24, Godot 4.8.0 .NET with Node 22, and Godot 4.3.0 standard with Node 22 and 24. Godot
4.2 and older 4.x (including Godot 4.2, which cannot read piped stdin on Windows) and Godot 3.x are
unsupported; the bridge rejects engines older than 4.3 with a clear `ready:false` error.

## Verify changes

Run the narrowest command covering the change, then widen as needed. Report real commands and their
results; never claim a check passed without its output.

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

- `FixtureSandbox` must print `[FixtureSandbox] PASS` and exit 0.
- The runner must print a line starting with `DONE` and exit 0 for each scenario.
- If Godot is unavailable, state which checks you could not run and why instead of substituting them.
- CI (`.github/workflows/ci.yml`) runs all of the above in the `Build & Test` job, which is required
  to merge; do not rename that job.

## Invariants and constraints

- **Determinism.** Simulation and observation code must not use wall-clock time, unseeded randomness
  or frame delta for gameplay rules. Keep JSON canonical (fixed key order, rounded numbers, invariant
  formatting) so replay comparisons stay byte-identical across platforms. Use `agent_play_json.gd`
  instead of `JSON.stringify`: Godot 4.3 prints whole floats as `1` while 4.8 prints `1.0`.
- **Runtime loading.** GDScript runtime modules must not `preload("res://addons/...")`; load
  sibling modules from `get_script().resource_path.get_base_dir()` so the same files run from the
  package path (no-addon runtime) and from `res://addons/agent_play/` (addon mode).
- **Versioning.** `protocolVersion` is `1`; replay `schemaVersion` is `2` (`schemaVersion: 1`
  replays remain readable) and the observation schema version is owned by the adapter. Bump them
  only for breaking changes and update the addon/runtime, MCP server, tests and
  [protocol.md](protocol.md) together.
- **Godot-owned files.** Never edit `*.tscn`, `*.tres`, `project.godot`, `*.import`, `*.cfg` or
  `.godot/` by hand, by patch or by script. Scene and resource changes belong in the Godot editor
  (use an editor MCP tool when one is connected); otherwise stop and give exact editor steps.
- **Local tooling and secrets.** Never commit `.env`, `.agent-play/`, `.godot/`, `.mcp/`, `.mcp.json`,
  `.vscode/`, `.ai-game-dev/`, `addons/godot_mcp/`, `Directory.Build.props` or build output
  (`bin/`, `obj/`). Some of these are ignored only in a local `.git/info/exclude`, so check
  `git status` before staging and stage explicit paths instead of `git add -A`.
- **Dependencies.** `mcp-server` stays dependency-free (Node built-ins and `node:test` only). Do not
  add npm or NuGet dependencies without asking.
- **Toolchain pins.** Keep Godot 4.8.0 as the primary CI version, Godot 4.3.0 as the minimum
  compatibility floor and Node 22+; do not upgrade them unasked. The in-engine runtime stays
  GDScript: do not introduce C# or GDExtension/Rust unless profiling shows a real bottleneck and an
  issue asks for it.
- **GDScript style.** Follow `.editorconfig`: tabs for indentation, `snake_case` functions and
  variables, `_camelCase` private fields, explicit types where inference would produce `Variant`
  (the repository's Godot settings treat inferred-from-Variant warnings as errors in some versions),
  and no `Node`-specific code in the pure helper modules (`agent_play_json.gd`,
  `agent_play_condition.gd`, `agent_play_manifest.gd`, `agent_play_replay_format.gd`).
- **Scope.** Make the smallest change that solves the issue. Do not reformat, rename or fix
  unrelated code in the same PR.

## Tests

- `Fixture/FixtureSandbox.gd` covers the core rules (canonical JSON, manifest validation, condition
  parsing/evaluation, replay v2 metadata build/parse and v1 compatibility) and the reference
  adapter/harness (seeding, normalization, pause/resume, batch parity, repeated determinism,
  scenarios, replay verification).
- `mcp-server/test/unit.test.mjs` covers CLI parsing, launch-mode validation, the addon installer,
  GDScript adapter scaffold generation, client config generation, tool schema generation, replay
  envelope parsing, `replay-diff` output and strict argument validation.
- `mcp-server/test/integration.test.mjs` covers the full MCP server <-> Godot bridge flow using the
  fixture adapter in the default no-addon mode, replay metadata compatibility (v1 and v2) and
  `replay-diff`, an installed addon runtime, generated client configs and the generated GDScript
  adapter scaffold with the bundled runtime.
- Add focused tests for behaviour the change introduces or fixes (including edge cases) in the
  existing test files (`Fixture/FixtureSandbox.gd`, `mcp-server/test/*.test.mjs`). Do not delete,
  skip or loosen a failing test to get green.

## Git workflow and GitHub rules

Follow the issue -> branch -> PR -> squash merge flow in
[CONTRIBUTING.md](../CONTRIBUTING.md#workflow-issue---branch---pr---merge-to-main). GitHub-specific
rules:

- Every GitHub action is performed as the repository owner's own account. Run
  `gh api user --jq .login` before the first write; if the active account is not the owner, stop and
  ask for authentication.
- Never use `@copilot`, never request or accept a Copilot review and never assign Copilot or another
  agent to an issue, PR or review.
- No agent attribution: no `Co-authored-by` agent trailer, no "generated with" notes and no mention
  of AI in issues, PRs, commits, titles or branch names.
- Issue and PR text is English, like the rest of the repository.
- Tags and releases only when explicitly requested.

## Definition of done

- The requested behaviour is implemented and covered by focused tests (or the change is
  documentation-only).
- The Godot sandbox, both fixture runner scenarios and the Node unit and integration tests pass, or
  the reason a check could not run is stated in the PR.
- Docs are updated when behaviour, commands, layout, protocol or limits change: `README.md` and the
  matching file in `docs/`.
- The PR links its issue and lists the commands actually run with their results.
