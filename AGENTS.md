# AGENTS.md

Instructions for AI coding agents and human contributors working in this repository. Read this
first, then follow the linked docs.

`godot-agent-play` provides deterministic headless agent play, scripted policies and replay
verification for Godot 4 games over MCP: a GDScript runtime (`addons/agent_play/`), an optional
addon copy of the same files, a dependency-free Node 22+ MCP stdio server (`mcp-server/`) and a
reference fixture (`Fixture/`).

## Non-negotiables

- **Workflow:** issue -> branch `<type>/<issue>-<slug>` from `main` -> PR with `Closes #<issue>` ->
  green `Build & Test` -> squash merge. Never push directly to `main`.
- **Verify:** run the checks in [docs/development.md](docs/development.md#verify-changes) and report
  real results; state which checks could not run and why.
- **Godot-owned files:** never edit `*.tscn`, `*.tres`, `project.godot`, `*.import`, `*.cfg` or
  `.godot/` by hand; use the Godot editor.
- **Versioning:** package releases follow SemVer (`package.json` and `SERVER_VERSION` in
  `mcp-server/src/protocol.js` stay in sync, `CHANGELOG.md` holds release notes); keep
  `protocolVersion` (`1`) and replay `schemaVersion` (`2`; `1` remains readable) compatible; update
  the runtime, MCP server, `replay-diff`, tests and [docs/protocol.md](docs/protocol.md) together.
  Release steps and the version bump checklist are in
  [docs/development.md](docs/development.md#releases-and-versioning).
- **Dependencies:** `mcp-server` stays dependency-free (Node built-ins and `node:test` only); ask
  before adding dependencies.
- **Local files:** never commit `.env`, `.agent-play/`, `.godot/`, `.mcp/`, `.mcp.json`, `.vscode/`,
  `.ai-game-dev/`, `addons/godot_mcp/`, `Directory.Build.props`, `bin/` or `obj/`; stage explicit
  paths instead of `git add -A`.
- **GitHub:** every action is performed as the repository owner's own account; never use `@copilot`,
  request Copilot reviews or add agent attribution to issues, PRs, commits or branch names.
- **Scope:** make the smallest change that solves the issue; do not reformat or fix unrelated code.

## Docs

| Topic | Read |
| --- | --- |
| Stack, layout, requirements, verification, invariants, GDScript style, tests | [docs/development.md](docs/development.md) |
| Contribution workflow, what we expect in a change, labels, releases | [CONTRIBUTING.md](CONTRIBUTING.md) |
| Adapter contract, launch modes, determinism, manifest, conditions | [docs/adapting.md](docs/adapting.md) |
| Bridge protocol, MCP tools, replay format and `replay-diff`, limits, versioning | [docs/protocol.md](docs/protocol.md) |
| MCP client configurations | [docs/clients.md](docs/clients.md) |
| Security and threat model | [docs/security.md](docs/security.md), [SECURITY.md](SECURITY.md) |
| Demo media | [docs/media/README.md](docs/media/README.md) |
