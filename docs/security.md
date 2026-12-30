# Security

`godot-agent-play` is local development tooling. It runs the game headlessly inside your project
and exposes a stdio MCP server to a local agent client; it is not a service and has no
authentication layer. To report a vulnerability, follow the private process in
[SECURITY.md](../SECURITY.md) instead of opening a public issue.

## Scope and trust model

- The MCP server is a child process launched by the local MCP client. It communicates over stdin and
  stdout only; it opens no network ports.
- The server spawns your Godot executable with `--headless --path <project> [extra Godot args]`
  followed by either `--script <runtime-launcher> -- --adapter=<res://script>` (default no-addon
  runtime from the package, or `--runtime` inside the project) or your `--bridge-scene` path (extra
  args come only from the explicit `--godot-arg` server option). The Godot process runs with your
  user's permissions and can read and write files inside the project (for example replays) and the
  adapter/runtime scripts it is told to load. Treat access to the MCP server as equivalent to
  running the game locally.
- The Godot process stdout is parsed for `@agent-play ` lines. Other game output is ignored for
  framing and only a bounded tail is kept for error messages; do not rely on this as a log sink.
- Do not expose the stdio server through a network bridge, remote shell or shared service. Do not
  run it against an untrusted project (a project can run arbitrary code in its adapter, scripts
  and scenes).

## Replays and file paths

- Replay names are validated with `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; path separators and `..`
  names are rejected.
- Replay paths are resolved under the configured replays directory (`--replays-dir`,
  `AGENT_PLAY_REPLAYS_DIR`, or `<project>/.agent-play/replays` by default) and must remain inside
  that directory.
- Replays can contain action logs and observations; keep `.agent-play/` out of version control if
  your game state is sensitive.
- `load_replay` reads a local JSON file and replays it inside the game; only load replay files you
  trust. The bridge validates the replay envelope (`schemaVersion` 1 or 2, v2 metadata fields, seed,
  input/observation counts, per-entry object shapes) and adapter action normalization before
  applying actions; v2 metadata mismatches against the active adapter are rejected before replaying.

## Input limits and stability

- Fixed maximums (`MAX_STEP_TICKS` 1200, `MAX_REPLAY_TICKS` 36000, `run_until` timeout 100..60000 ms
  and `maxTicks` 1..36000)
  bound a single request. Oversized action arrays, replay envelopes and deeply nested conditions or
  JSON are rejected with structured errors before per-entry work.
- Non-finite numbers are rejected in conditions, bridge action/option payloads and replay
  envelopes, and malformed observation metric values fail condition evaluation with an error instead
  of causing an unhandled script error. See the error surface table in
  [protocol.md](protocol.md#error-surfaces).
- The MCP server also bounds bridge command timeouts: a timed-out bridge is killed and every
  pending request is rejected; a crashed or malformed bridge exits cleanly, pending requests reject
  with the process failure, and the next request starts a fresh bridge without a stale exit event
  disturbing it.
- The bridge processes requests serially and ignores nothing silently: invalid JSON, non-object
  requests, invalid commands/fields/types/ranges and adapter validation errors return `ok:false`;
  blank lines are ignored and malformed game logs interleaved on stdout never break protocol lines.
- The MCP server maps these failures to JSON-RPC errors (`-32700`, `-32600`, `-32601`, `-32602`,
  `-32603`) or MCP tool results with `isError: true`; unknown tool arguments, invalid types, invalid
  options and unknown metrics are rejected with messages instead of being coerced.

## Secrets and repository hygiene

- Never commit `.env`, tokens, API keys, local machine paths, `.agent-play/` replays, local editor
  addons (for example `addons/godot_mcp/`), `.ai-game-dev/`, `.mcp/`, `.vscode/` or build output.
  The repository `.gitignore` covers the common cases.
- The addon and MCP server have no credentials or remote endpoints.
- CI runs with `contents: read` permissions only.

## Exported games

Do not ship the development tooling in released games:

- Exclude `addons/agent_play/*` (if installed), `AgentPlay/*` (adapters) and any bridge/runner scenes
  from Godot export presets.
- Do not reference the bridge, runner or adapter scripts from your main scene, autoloads or shipped
  resources; the default no-addon runtime keeps the engine launcher outside the project entirely.
- Keep replay directories (`.agent-play/`) and MCP client configuration local.

The runtime includes no debug menus, cheat keys or release-facing toggles; the bridge runs only when
the bundled launcher is explicitly started with `--script` (or a scene containing
`agent_play_bridge.gd` is launched), and the runner only when its launcher is explicitly started.
