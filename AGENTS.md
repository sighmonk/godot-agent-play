# AGENTS.md

Instructions for AI coding agents and human contributors working in this repository. Read this file
before changing anything.

## What this repository is

`godot-agent-play` provides deterministic headless agent play, scripted policies and replay
verification for Godot 4 .NET games, exposed over MCP. It is not a game: it is a reusable addon
(`addons/agent_play/`) plus a dependency-free Node.js MCP stdio server (`mcp-server/`). `Fixture/` is
a small reference adapter and sandbox that exercises the full contract.

| Path | Contents |
| --- | --- |
| `addons/agent_play/Core/` | Pure C# protocol constants, manifest, observation, condition parser, replay format and validation. No Godot node code. |
| `addons/agent_play/Godot/` | `AgentPlayHarness`, `AgentPlayBridge` and `AgentPlayRunner` node scripts. |
| `Fixture/` | Reference adapter (`FixtureAdapter.cs`), bridge/runner/sandbox scenes and `FixtureSandbox.cs`. |
| `mcp-server/` | Node 22+ ESM MCP stdio server, CLI and tests. Uses only Node built-ins. |
| `Tests/AgentPlay.Tests/` | xUnit tests for the core rules. |
| `docs/` | [Adapting your game](docs/adapting.md), [MCP clients](docs/clients.md), [protocol](docs/protocol.md), [security](docs/security.md), [demo media](docs/media/README.md). Keep them in sync with behaviour and limits. |
| Contributor docs | [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), [SECURITY.md](SECURITY.md). |

## Requirements

| Component | Version |
| --- | --- |
| Godot | 4.8 .NET primary; 4.7 .NET compatibility (on Windows use the console executable) |
| .NET SDK | 10 for Godot 4.8; 8 or newer for Godot 4.7 compatibility |
| Node.js | 22 or newer (22 and 24 are tested) |

Godot is not always on `PATH`. The MCP server resolves it from `GODOT_BIN`, `GODOT_PATH`, `GODOT`,
then `C:\Godot\4.8.0mono\Godot_v4.8-stable_mono_win64_console.exe` on Windows, then `godot`.
Set `GODOT_BIN` to the console executable when running Godot checks on Windows.

Supported engines are Godot 4.8.x .NET (`net10.0`, primary) and Godot 4.7.x .NET (`net8.0`,
compatibility). Godot 4.6 and older, GDScript-only projects and Godot 3.x are unsupported; GDScript
support is tracked in #27. The repository csproj pins `Godot.NET.Sdk` `4.8.0` and `net10.0`; CI's
`Compatibility` matrix retargets a checkout to `4.7.2`/`net8.0` for the Godot 4.7.2 jobs with Node
22/24, and also runs Godot 4.8.0 with Node 24.

## Verify changes

Run the narrowest command covering the change, then widen as needed. Report real commands and their
results; never claim a check passed without its output.

```powershell
dotnet build Godot.AgentPlay.sln --nologo
dotnet format Godot.AgentPlay.sln --verify-no-changes
dotnet test Godot.AgentPlay.sln --nologo

node --test mcp-server/test/unit.test.mjs
node --test mcp-server/test/integration.test.mjs
```

`mcp-server/test/integration.test.mjs` spawns Godot and the fixture bridge scene, so it needs a
working Godot 4.8 .NET executable (see above).

If a local `addons/godot_mcp/` exists, Git ignores it but the SDK project glob still compiles it,
so `dotnet format` may report errors in that folder. Check only repository code with:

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
- If Godot is unavailable, state which checks you could not run and why instead of substituting them.
- CI (`.github/workflows/ci.yml`) runs all of the above in the `Build & Test` job, which is required
  to merge.

## Invariants and constraints

- **Determinism.** Simulation and observation code must not use wall-clock time, unseeded randomness
  or frame delta for gameplay rules. Keep JSON canonical (fixed key order, invariant culture) so
  replay comparisons stay byte-identical across platforms.
- **Versioning.** `protocolVersion` and replay `schemaVersion` are `1`; the observation schema
  version is owned by the adapter. Bump them only for breaking changes and update the addon,
  MCP server, tests and [docs/protocol.md](docs/protocol.md) together.
- **Godot-owned files.** Never edit `*.tscn`, `*.tres`, `project.godot`, `*.import`, `*.cfg` or
  `.godot/` by hand, by patch or by script. Scene and resource changes belong in the Godot editor
  (use an editor MCP tool when one is connected); otherwise stop and give exact editor steps.
- **Local tooling and secrets.** Never commit `.env`, `.agent-play/`, `.godot/`, `.mcp/`, `.mcp.json`,
  `.vscode/`, `.ai-game-dev/`, `addons/godot_mcp/`, `Directory.Build.props` or build output
  (`bin/`, `obj/`). Some of these are ignored only in a local `.git/info/exclude`, so check
  `git status` before staging and stage explicit paths instead of `git add -A`.
- **Dependencies.** `mcp-server` stays dependency-free (Node built-ins and `node:test` only). Do not
  add npm or NuGet dependencies without asking.
- **Toolchain pins.** Keep `Godot.NET.Sdk/4.8.0`, `net10.0` for the primary build, the Godot
  4.7.2/`net8.0` compatibility matrix and Node 22+; do not upgrade them unasked.
- **C# style.** Follow `.editorconfig`: file-scoped namespaces, nullable enabled, `_camelCase` private
  fields, `I` prefix for interfaces. `Node`-derived classes must be `partial`.
- **Scope.** Make the smallest change that solves the issue. Do not reformat, rename or fix
  unrelated code in the same PR.

## Tests

- `Tests/AgentPlay.Tests/` covers the core rules (manifest validation, condition parsing,
  observation, replay format) without Godot.
- `mcp-server/test/unit.test.mjs` covers CLI parsing, the addon installer, adapter scaffold
  generation, client config generation, tool schema generation and strict argument validation.
- `mcp-server/test/integration.test.mjs` covers the full MCP server <-> Godot bridge flow using the
  fixture and starts the server from generated client configs.
- `Fixture/FixtureSandbox.cs` covers seeding, normalization, pause/resume, batch parity, repeated
  determinism, scenarios, conditions and replay verification.
- Add focused tests for behaviour the change introduces or fixes (including edge cases) in the
  existing test project or test file. Do not delete, skip or loosen a failing test to get green.

## Git workflow: issue -> branch -> PR -> merge to main

Every change, human or AI, follows this flow. `main` is protected: no direct pushes, force pushes or
deletions; PRs require a green `Build & Test` check; only squash merges are allowed and the head
branch is deleted on merge.

1. **Issue first.** Open a GitHub issue (or reuse an existing one) describing the goal, scope and
   acceptance criteria before changing code.
2. **Branch from `main`.** Use `<type>/<issue>-<slug>`, for example `feat/42-player-dash`,
   `fix/91-null-guard`, `docs/7-protocol-notes` or `chore/1-ai-ready-repo`. Keep the issue number in
   the branch name. Never commit or push to `main`.
3. **Commit.** Use Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `ci:`),
   imperative mood, subject at most 72 characters and the "why" in the body. One logical change per
   commit. Never force-push a shared branch.
4. **Open a PR** against `main` with the repository template: what changed, why, the linked issue
   (`Closes #<issue>`) and real verification output. Keep the PR focused and resolve review threads.
5. **Merge.** Squash merge only after `Build & Test` is green. If checks fail, fix the branch; do not
   merge with failing or missing checks.

GitHub rules:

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
- `dotnet build`, `dotnet format --verify-no-changes`, `dotnet test` and the Node tests pass; Godot
  sandbox and fixture scenarios pass or the reason they could not be run is stated in the PR.
- Docs are updated when behaviour, commands, layout, protocol or limits change: `README.md` and the
  matching file in `docs/`.
- The PR links its issue and lists the commands actually run with their results.
