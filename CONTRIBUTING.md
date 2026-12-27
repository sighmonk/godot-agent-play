# Contributing to godot-agent-play

Thanks for helping improve `godot-agent-play`! Bug reports, documentation fixes, tests and focused
features are all welcome. AI coding agents should also read [AGENTS.md](AGENTS.md); it is the source
of truth for the stack, invariants and verification commands.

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
| Godot | 4.8.x .NET (primary) or 4.7.x .NET (compatibility); on Windows use the console executable |
| .NET SDK | 10 for Godot 4.8; 8 or newer for Godot 4.7 compatibility |
| Node.js | 22 or newer (22 and 24 are tested) |

Godot is not always on `PATH`. The MCP server resolves it from `GODOT_BIN`, `GODOT_PATH`, `GODOT`,
then `C:\Godot\4.8.0mono\Godot_v4.8-stable_mono_win64_console.exe` on Windows, then `godot`. Set
`GODOT_BIN` to the console executable when running Godot checks on Windows.

## Setup and verification

Fork and clone the repository, then run the checks relevant to your change from the repository root.

```powershell
dotnet build Godot.AgentPlay.sln --nologo
dotnet format Godot.AgentPlay.sln --verify-no-changes
dotnet test Godot.AgentPlay.sln --nologo

node --test mcp-server/test/unit.test.mjs
node --test mcp-server/test/integration.test.mjs
```

`mcp-server/test/integration.test.mjs` spawns Godot and the fixture bridge scene, so it needs a
working Godot 4.8 .NET executable (see above).

If you have a local, Git-ignored `addons/godot_mcp/` folder, the SDK project glob still compiles it
and `dotnet format` reports errors there. Check only repository code with:

```powershell
dotnet format Godot.AgentPlay.sln --verify-no-changes --exclude addons/godot_mcp
```

Godot-dependent checks:

```powershell
godot --headless --path . --import
godot --headless --path . res://Fixture/FixtureSandbox.tscn
godot --headless --path . res://Fixture/FixtureRunner.tscn -- --scenario=idle-2s
godot --headless --path . res://Fixture/FixtureRunner.tscn -- --scenario=first-kill
```

- `FixtureSandbox` must print `[FixtureSandbox] PASS` and exit 0.
- `FixtureRunner` must print a line starting with `DONE` and exit 0.
- If Godot is unavailable, say which checks you could not run and why in the pull request instead of
  substituting them.

CI (`.github/workflows/ci.yml`) runs all of the above in the required `Build & Test` job
(Godot 4.8.0, .NET 10, Node 22) and repeats the build, tests, fixture checks and MCP integration
test in the `Compatibility` matrix: Godot 4.7.2 with .NET 8 and `net8.0` on Node 22 and 24, and
Godot 4.8.0 on Node 24.

To reproduce a Godot 4.7 job locally, temporarily change `Godot.NET.Sdk/4.8.0` to
`Godot.NET.Sdk/4.7.2` in `Godot.AgentPlay.csproj` and `net10.0` to `net8.0` in both csproj files
(do not commit those edits), install the .NET 8 SDK and use a Godot 4.7.2 .NET executable for the
Godot checks. The CI compatibility job applies the same change to its checkout. Godot 4.6 and
older, GDScript-only projects and Godot 3.x are unsupported; see the compatibility table in
[README.md](README.md#compatibility) and the GDScript tracking issue
[#27](https://github.com/sighmonk/godot-agent-play/issues/27).

## Project layout

| Path | Contents |
| --- | --- |
| `addons/agent_play/Core/` | Pure C# protocol constants, manifest, observation, condition parser, replay format and validation |
| `addons/agent_play/Godot/` | `AgentPlayHarness`, `AgentPlayBridge` and `AgentPlayRunner` node scripts |
| `Fixture/` | Reference adapter (`FixtureAdapter.cs`), bridge/runner/sandbox scenes and `FixtureSandbox.cs` |
| `mcp-server/` | Node 22+ ESM MCP stdio server, CLI and tests |
| `Tests/AgentPlay.Tests/` | xUnit tests for the core rules |
| `docs/` | [Adapting your game](docs/adapting.md), [MCP clients](docs/clients.md), [protocol](docs/protocol.md), [security](docs/security.md) |

## Workflow: issue -> branch -> PR -> merge to main

Every change, human or AI, follows the same flow. `main` is protected: no direct pushes, force
pushes or deletions; pull requests require a green `Build & Test` check; only squash merges are
allowed and the head branch is deleted on merge.

1. **Open an issue** (or comment on an existing one) describing the goal, scope and acceptance
   criteria. Choose the bug report or feature/task form; use the compatibility report form for
   Godot/.NET/Node version issues.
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
  project or test file (`Tests/AgentPlay.Tests/`, `mcp-server/test/`, or `Fixture/FixtureSandbox.cs`).
  Do not delete, skip or loosen a failing test to get green.
- **Documentation.** Update `README.md` and the matching file in `docs/` when behaviour, commands,
  layout, protocol or limits change. Every fenced block needs a language and every command must be
  copy-pasteable and actually work.
- **Determinism.** Simulation and observation code must not use wall-clock time, unseeded randomness
  or frame delta for gameplay rules. Keep JSON canonical (fixed key order, invariant culture) so
  replay comparisons stay byte-identical across platforms.
- **Versioning.** `protocolVersion` and replay `schemaVersion` are `1`; the observation schema
  version is owned by the adapter. Bump them only for breaking changes and update the addon, MCP
  server, tests and `docs/protocol.md` together.
- **Godot-owned files.** Do not edit `*.tscn`, `*.tres`, `project.godot`, `*.import`, `*.cfg` or
  `.godot/` by hand, by patch or by script. Scene and resource changes belong in the Godot editor;
  if you cannot open the editor, describe the exact editor steps in the PR.
- **Dependencies.** `mcp-server` stays dependency-free (Node built-ins and `node:test` only). Ask in
  an issue before adding npm packages or NuGet packages.
- **Toolchain pins.** Keep `Godot.NET.Sdk` `4.8.0` and `net10.0` for the primary build, the Godot
  4.7.2/`net8.0` compatibility matrix and Node 22+ unless the issue explicitly asks to change them.
- **C# style.** Follow `.editorconfig`: file-scoped namespaces, nullable enabled, `_camelCase`
  private fields, `I` prefix for interfaces. `Node`-derived classes must be `partial`.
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

Tags and releases are cut by the maintainer only when explicitly requested. `package.json` version
and protocol/schema versions are bumped together with the matching documentation updates.
