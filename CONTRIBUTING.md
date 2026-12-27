# Contributing to godot-agent-play

Thanks for helping improve `godot-agent-play`! Bug reports, documentation fixes, tests and focused
features are all welcome. AI coding agents should start with [AGENTS.md](AGENTS.md) and the detailed
stack, invariants and verification reference in [docs/development.md](docs/development.md).

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). By participating you agree to
uphold it. Report unacceptable behaviour privately to the maintainer via
[GitHub](https://github.com/sighmonk) or a [private security advisory](https://github.com/sighmonk/godot-agent-play/security/advisories/new).

## Security

Do not open a public issue for security vulnerabilities. Follow [SECURITY.md](SECURITY.md) to report
them privately.

## Requirements

| Component | Version |
| --- | --- |
| Godot | 4.3 minimum; 4.8 primary. Standard or .NET build (on Windows use the console executable) |
| Node.js | 22 or newer (22 and 24 are tested) |

No .NET SDK is required: the in-engine runtime is GDScript. Godot is not always on `PATH`. The MCP
server resolves it from `GODOT_BIN`, `GODOT_PATH`, `GODOT`, then
`C:\Godot\4.8.0mono\Godot_v4.8-stable_mono_win64_console.exe` on Windows, then `godot`. Set
`GODOT_BIN` to the console executable when running Godot checks on Windows.

Godot 4.2 and older are below the supported floor: the stdio bridge needs piped stdin, which
Godot 4.2 cannot read on Windows, and the bridge rejects engines older than 4.3 with a clear error.

## Setup and verification

Fork and clone the repository, then run the checks relevant to your change from the repository root.

```powershell
godot --headless --path . --import
godot --headless --path . --script res://Fixture/FixtureSandbox.gd
godot --headless --path . --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://Fixture/FixtureAdapter.gd --scenario=idle-2s
godot --headless --path . --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://Fixture/FixtureAdapter.gd --scenario=first-kill

node mcp-server/scripts/benchmark.mjs --smoke

node --test mcp-server/test/unit.test.mjs
node --test mcp-server/test/integration.test.mjs
```

- `FixtureSandbox` must print `[FixtureSandbox] PASS` and exit 0.
- The runner must print a line starting with `DONE` and exit 0 for each scenario.
- `mcp-server/test/integration.test.mjs` spawns Godot against the fixture adapter and needs Godot
  4.3+.
- If Godot is unavailable, say which checks you could not run and why in the pull request instead
  of substituting them.

CI (`.github/workflows/ci.yml`) runs all of the above in the required `Build & Test` job (Godot
4.8.0 standard, Node 22), including the release artifact smoke check, and repeats them in the
`Compatibility` matrix: Godot 4.8.0 standard with Node 24, Godot 4.8.0 .NET with Node 22, and Godot
4.3.0 standard with Node 22 and 24. Godot 4.2 and older, and Godot 3.x, are unsupported; see the
compatibility table in [docs/adapting.md](docs/adapting.md#supported-godot-versions).

## Project layout

| Path | Contents |
| --- | --- |
| `addons/agent_play/` | GDScript runtime: protocol/JSON/condition/manifest/replay helpers, `agent_play_harness.gd`, `agent_play_bridge.gd`, `agent_play_runner.gd` and the `*_main.gd` launchers |
| `Fixture/` | Reference adapter (`FixtureAdapter.gd`) and headless self-check (`FixtureSandbox.gd`) |
| `mcp-server/` | Node 22+ ESM MCP stdio server, CLI, release helper and tests |
| `docs/` | [Adapting your game](docs/adapting.md), [MCP clients](docs/clients.md), [protocol](docs/protocol.md), [security](docs/security.md), [demo media](docs/media/README.md) |

## Workflow: issue -> branch -> PR -> merge to main

Every change, human or AI, follows the same flow. `main` is protected: no direct pushes, force
pushes or deletions; pull requests require a green `Build & Test` check; only squash merges are
allowed and the head branch is deleted on merge.

1. **Open an issue** (or comment on an existing one) describing the goal, scope and acceptance
   criteria. Choose the bug report or feature/task form; use the compatibility report form for
   Godot/Node.js/OS version issues.
2. **Branch from `main`** using `<type>/<issue>-<slug>`, for example `feat/42-player-dash`,
   `fix/91-null-guard`, `docs/7-protocol-notes` or `chore/1-ai-ready-repo`. Keep the issue number in
   the branch name and never commit or push to `main`.
3. **Commit** using Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `ci:`),
   imperative mood, subject at most 72 characters and the "why" in the body. One logical change per
   commit. Do not force-push a shared branch.
4. **Open a pull request** against `main` using the repository template: what changed, why, the
   linked issue (`Closes #<issue>`) and real verification output. Resolve review threads; keep the
   PR focused.
5. **Merge** by squash merge only after `Build & Test` is green. Do not merge with failing or
   missing checks.

## What we expect in a change

- **Tests.** Add focused tests for behaviour the change introduces or fixes, in the existing test
  files (`Fixture/FixtureSandbox.gd`, `mcp-server/test/`). Do not delete, skip or loosen a failing
  test to get green.
- **Documentation.** Update `README.md` and the matching file in `docs/` when behaviour, commands,
  layout, protocol or limits change. Every fenced block needs a language and every command must be
  copy-pasteable and actually work.
- **Determinism.** Simulation and observation code must not use wall-clock time, unseeded randomness
  or frame delta for gameplay rules. Keep JSON canonical (fixed key order, rounded numbers) so
  replay comparisons stay byte-identical across platforms; use `agent_play_json.gd` for encoding.
- **Two launch paths.** Runtime modules must keep working both from the package path (no-addon
  runtime) and from `res://addons/agent_play/` (addon mode): load sibling scripts from
  `get_script().resource_path.get_base_dir()` instead of `res://` preloads.
- **Versioning.** Package releases follow SemVer (`package.json` and `SERVER_VERSION` in
  `mcp-server/src/protocol.js` stay in sync; see [docs/protocol.md](docs/protocol.md#versioning)).
  `protocolVersion` is `1`; replay `schemaVersion` is `2` (`schemaVersion: 1` replays remain readable)
  and the observation schema version is owned by the adapter. Bump compatibility versions only for
  breaking changes and update the runtime, MCP server, tests and `docs/protocol.md` together.
- **Godot-owned files.** Do not edit `*.tscn`, `*.tres`, `project.godot`, `*.import`, `*.cfg` or
  `.godot/` by hand, by patch or by script. Scene and resource changes belong in the Godot editor;
  if you cannot open the editor, describe the exact editor steps in the PR.
- **Dependencies.** `mcp-server` stays dependency-free (Node built-ins and `node:test` only). Ask in
  an issue before adding npm packages.
- **Toolchain pins.** Keep Godot 4.8.0 as the primary CI version, Godot 4.3.0 as the minimum floor
  and Node 22+ unless the issue explicitly asks to change them.
- **GDScript style.** Follow `.editorconfig`: tabs, `snake_case`, `_camelCase` private fields,
  explicit types when inference would produce `Variant`.
- **Scope.** Make the smallest change that solves the issue. Do not reformat, rename or fix
  unrelated code in the same PR.
- **Local files.** Do not commit `.env`, `.agent-play/`, `.godot/`, `.mcp/`, `.mcp.json`, `.vscode/`,
  `.ai-game-dev/`, `addons/godot_mcp/`, `Directory.Build.props` or build output (`bin/`, `obj/`).
  Stage explicit paths instead of `git add -A`.
- **Attribution.** Do not add AI attribution: no `Co-authored-by` agent trailer, no "generated with"
  notes and no mention of AI agents in issues, PRs, commits, titles or branch names. Do not use
  `@copilot`, request a Copilot review or assign a coding agent to an issue or PR.
- **Language.** Issues, PRs, docs, code and commit messages are in English.

## Labels

Issues are triaged with a small label set: `bug`, `enhancement`, `docs`, `tooling`, `compatibility`
and `good first issue`, plus GitHub's standard status labels. Pick the label that matches the form
you use; maintainers may adjust labels during triage.

## Releases

Tags and releases are cut by the maintainer through the
[Release workflow](.github/workflows/release.yml) (manual `workflow_dispatch` on `main` or a pushed
`vX.Y.Z` tag) only when explicitly requested. Follow the version bump checklist in
[docs/development.md](docs/development.md#releases-and-versioning): package SemVer lives in
`package.json` and `mcp-server/src/protocol.js` (`SERVER_VERSION`), and `CHANGELOG.md` holds the
release notes. Bump `protocolVersion`/replay `schemaVersion` only for breaking compatibility changes,
together with the matching documentation and tests. The runtime is GDScript, so no C# files need
bumping.
