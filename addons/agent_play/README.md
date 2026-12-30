# agent_play runtime addon

GDScript runtime for **Agent Play: Test your game!** (`godot-agent-play`): deterministic headless
agent play, scripted policies and replay verification for Godot 4.3+ games (standard and .NET
builds).

This folder is the in-engine half of the tool. It contains the headless harness, the stdin/stdout
bridge, the condition parser, the manifest validator, the canonical JSON helpers, the replay format
and the headless runner. The companion Node 22+ MCP stdio server and CLI live in
[`sighmonk/godot-agent-play`](https://github.com/sighmonk/godot-agent-play) and its
[GitHub Releases](https://github.com/sighmonk/godot-agent-play/releases).

## Installation

- **Godot Asset Store:** install *Agent Play: Test your game!* from the editor's Asset Store tab (or
  import the release's `godot-agent-play-vX.Y.Z-asset-store.zip`). The files land in
  `res://addons/agent_play/`.
- **CLI installer:** from a release archive or checkout, run
  `node mcp-server/bin/godot-agent-play.js install-addon <project>` (or use the default no-addon
  runtime with `--adapter`, which needs nothing copied into the project).

There is no `plugin.cfg` or EditorPlugin: nothing appears under **Project Settings → Plugins**. The
runtime is launched by the MCP server, the headless runner or an editor-authored bridge scene.

## Using it

The runtime is generic. Your game keeps a small adapter script (a `Node` with duck-typed methods)
that owns the game rules, manifest, actions, observations, metrics and policies. Generate a starter
adapter with `godot-agent-play init-adapter <project> --name MyGameAdapter` from the CLI, or read
the [adapter guide](https://github.com/sighmonk/godot-agent-play/blob/main/docs/adapting.md).

Run a scenario with the addon installed:

```powershell
godot --headless --path <project> --script res://addons/agent_play/agent_play_runner_main.gd `
  -- --adapter=res://AgentPlay/MyGameAdapter.gd --scenario=idle-2s
```

Use the MCP server with this installed copy instead of the bundled no-addon runtime:

```powershell
node <release>/mcp-server/bin/godot-agent-play.js --project <project> `
  --adapter res://AgentPlay/MyGameAdapter.gd `
  --runtime res://addons/agent_play/agent_play_bridge_main.gd
```

Or author a bridge scene in the Godot editor (root `Node` with
`res://addons/agent_play/agent_play_bridge.gd` and a child adapter node) and pass
`--bridge-scene res://AgentPlay/Bridge.tscn`.

## Protocol and limits

- `protocolVersion` is `1`; keep the runtime and MCP server on the same protocol version. The
  bridge ready handshake advertises `runtime: "gdscript"` and the supported `features` identifiers
  (`choices`, `maxTicks`, `policyOptions`, `bundledRuntime`); `godot-agent-play capabilities --json`
  reports the same feature surface without launching Godot.
- Replay files use `schemaVersion` `2` (self-describing metadata); `schemaVersion` `1` replays remain
  readable.
- Optional draft/choice fields: observations may expose pending options as `choices` and actions
  select one with `choice` (index or id); `run_until` accepts a deterministic `maxTicks` budget
  alongside or instead of `timeoutMs` and reports `ticksRun` and `elapsedMs`.
- Supported engines: Godot 4.3 or newer; Godot 4.8 is the primary tested version. Godot 4.2 and
  older are rejected at startup.
- Details: [protocol](https://github.com/sighmonk/godot-agent-play/blob/main/docs/protocol.md),
  [determinism and scenarios](https://github.com/sighmonk/godot-agent-play/blob/main/docs/adapting.md),
  [security](https://github.com/sighmonk/godot-agent-play/blob/main/docs/security.md).

## Exports

Do not ship this addon in exported games: exclude `addons/agent_play/*`, `AgentPlay/*` and any
bridge scene from export presets, and keep `.agent-play/` out of version control.

## License

MIT — see [LICENSE](LICENSE). The addon icon uses the sighmonk brand palette; see
[`docs/asset-store.md`](https://github.com/sighmonk/godot-agent-play/blob/main/docs/asset-store.md).
