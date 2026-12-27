# GitHub Copilot instructions

The project instructions start in [AGENTS.md](../AGENTS.md), with the detailed stack, verification
commands, invariants and test notes in [docs/development.md](../docs/development.md) and the
contributor workflow in [CONTRIBUTING.md](../CONTRIBUTING.md). Read them before making changes.

Non-negotiables:

- Workflow is issue -> branch `<type>/<issue>-<slug>` from `main` -> PR with `Closes #<issue>` ->
  green `Build & Test` check -> squash merge. Never push directly to `main`.
- Verify with the commands in `docs/development.md` and report real results; state which checks
  could not run (for example Godot checks when no Godot executable is available). Keep the
  supported compatibility matrix in sync (GDScript runtime on Godot 4.3+ standard and .NET; 4.8
  primary; engines older than 4.3 are rejected by the bridge).
- Never edit Godot-owned files (`*.tscn`, `*.tres`, `project.godot`, `*.import`, `.godot/`) by hand.
- Never commit local MCP/agent artifacts or secrets (`.ai-game-dev/`, `addons/godot_mcp/`, `.mcp/`,
  `.mcp.json`, `.vscode/`, `Directory.Build.props`, `.env`, `.agent-play/`, `bin/`, `obj/`).
- Keep package version (`package.json` and `SERVER_VERSION` in `mcp-server/src/protocol.js`) and
  `protocolVersion` (`1`)/replay `schemaVersion` (`2`, with `1` still readable) compatible; update
  the addon, MCP server and `replay-diff` together and follow the
  [release checklist](../docs/development.md#releases-and-versioning).
- No agent attribution in commits, issues or PRs; never use `@copilot` or request Copilot reviews.
