# GitHub Copilot instructions

The project instructions live in [AGENTS.md](../AGENTS.md). Read it before making changes and treat
it as the source of truth for stack, verification commands, invariants and the Git workflow.

Non-negotiables:

- Workflow is issue -> branch `<type>/<issue>-<slug>` from `main` -> PR with `Closes #<issue>` ->
  green `Build & Test` check -> squash merge. Never push directly to `main`.
- Verify with the commands in AGENTS.md and report real results; state which checks could not run
  (for example Godot checks when no Godot executable is available, or the MCP integration tests on
  Windows with Godot 4.2, which cannot read piped stdin). Keep the supported compatibility matrix
  in sync (GDScript runtime on Godot 4.2+ standard and .NET; 4.8 primary; Windows stdio bridge
  needs Godot 4.3+).
- Never edit Godot-owned files (`*.tscn`, `*.tres`, `project.godot`, `*.import`, `.godot/`) by hand.
- Never commit local MCP/agent artifacts or secrets (`.ai-game-dev/`, `addons/godot_mcp/`, `.mcp/`,
  `.mcp.json`, `.vscode/`, `Directory.Build.props`, `.env`, `.agent-play/`, `bin/`, `obj/`).
- Keep `protocolVersion`/`schemaVersion` compatible and update the addon and MCP server together.
- No agent attribution in commits, issues or PRs; never use `@copilot` or request Copilot reviews.
