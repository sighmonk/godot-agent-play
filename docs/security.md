# Security

`godot-agent-play` is local development tooling. It runs the game headlessly inside your project
and exposes a stdio MCP server to a local agent client; it is not a service and has no
authentication layer. To report a vulnerability, follow the private process in
[SECURITY.md](../SECURITY.md) instead of opening a public issue.

## Scope and trust model

- The MCP server is a child process launched by the local MCP client. It communicates over stdin and
  stdout only; it opens no network ports.
- The server spawns your Godot executable with `--headless --path <project> [extra Godot args]
  <bridge-scene>` (extra args come only from the explicit `--godot-arg` server option). The
  Godot process runs with your user's permissions and can read and write files inside the project
  (for example replays). Treat access to the MCP server as equivalent to running the game locally.
- The Godot process stdout is parsed for `@agent-play ` lines. Other game output is ignored for
  framing and only a bounded tail is kept for error messages; do not rely on this as a log sink.
- Do not expose the stdio server through a network bridge, remote shell or shared service. Do not
  run it against an untrusted project (a project can run arbitrary code in its adapter, build
  scripts and scenes).

## Replays and file paths

- Replay names are validated with `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; path separators and `..`
  names are rejected.
- Replay paths are resolved under the configured replays directory (`--replays-dir`,
  `AGENT_PLAY_REPLAYS_DIR`, or `<project>/.agent-play/replays` by default) and must remain inside
  that directory.
- Replays can contain action logs and observations; keep `.agent-play/` out of version control if
  your game state is sensitive.
- `load_replay` reads a local JSON file and replays it inside the game; only load replay files you
  trust. The bridge validates the replay envelope (`schemaVersion`, seed, input/observation counts,
  per-entry object shapes) and adapter action normalization before applying actions.

## Input limits and stability

- Fixed maximums (`MaxStepTicks` 1200, `MaxReplayTicks` 7200, `run_until` timeout 100..60000 ms)
  bound a single request. The MCP server also bounds bridge command timeouts and restarts a timed-out
  bridge.
- The bridge processes requests serially and ignores nothing silently: errors return a tool error
  or JSON-RPC error to the client.
- Unknown tool arguments, invalid types, invalid options and unknown metrics are rejected with
  messages instead of being coerced.

## Secrets and repository hygiene

- Never commit `.env`, tokens, API keys, local machine paths, `.agent-play/` replays, local editor
  addons (for example `addons/godot_mcp/`), `.ai-game-dev/`, `.mcp/`, `.vscode/` or build output.
  The repository `.gitignore` covers the common cases.
- The addon and MCP server have no credentials or remote endpoints.
- CI runs with `contents: read` permissions only.

## Exported games

Do not ship the development tooling in released games:

- Exclude `addons/agent_play/*`, bridge/runner scenes and adapter scripts from Godot export presets.
- Exclude the addon C# scripts from exported assemblies with the conditional `Compile Remove` shown
  in [adapting.md](adapting.md#keeping-tooling-out-of-exports).
- Do not reference the bridge or runner scenes from your main scene, autoloads or shipped resources.
- Keep replay directories and MCP client configuration local.

The addon includes no debug menus, cheat keys or release-facing toggles; the bridge runs only when a
scene containing `AgentPlayBridge` is explicitly launched. `AgentPlayRunner` runs only when its
scene is explicitly launched, so keep that scene out of exports too.
