# Connecting MCP clients

`godot-agent-play` runs as a local stdio MCP server. Any client that can launch a stdio command
can drive the game: the client starts the CLI with
`--project <game-dir> --adapter <res://AgentPlay/GameAdapter.gd>`, and the server spawns Godot
headlessly with the bundled GDScript runtime (`--script`) or your addon runtime/scene if you
configure one. The adapter is game-owned; see [adapting.md](adapting.md).

The MCP server is published on npm as `godot-agent-play`. Pin the release version in the client
config so upgrades are explicit; `npx` runs without a global install (add `-y` so the client's
non-interactive shell does not wait for a package-install prompt):

```json
{
  "command": "npx",
  "args": [
    "-y",
    "godot-agent-play@X.Y.Z",
    "--project",
    "/path/to/your/game",
    "--adapter",
    "res://AgentPlay/GameAdapter.gd"
  ]
}
```

Replace `X.Y.Z` with the release version (for example `0.1.1`). Installing globally with
`npm install -g godot-agent-play@X.Y.Z` and using `"command": "godot-agent-play"` also works when
`npx` is not available in the client's environment. To update, change the pinned version in the
client config and, if you installed the addon, run
`npx -y godot-agent-play@X.Y.Z update-addon <game-dir>`. Without npm, download the pinned
`godot-agent-play-vX.Y.Z.zip` from the
[Releases page](https://github.com/sighmonk/godot-agent-play/releases) and point the client at its
absolute `mcp-server/bin/godot-agent-play.js` path (pin all `X.Y.Z` versions to the same release).
Pinned install and update commands are in
[development.md](development.md#releases-and-versioning). The examples below use the default no-addon
runtime (`--adapter`). If you installed the addon and want to pin its runtime, add
`"--runtime", "res://addons/agent_play/agent_play_bridge_main.gd"` after `--adapter`; if you authored
a bridge scene in the editor, replace `--adapter <path>` with
`--bridge-scene res://AgentPlay/Bridge.tscn`.

## Generate a ready-to-paste config

`godot-agent-play config` prints the exact config block for a client to stdout and a one-line hint
with the target file to stderr. Paths are absolute and escaped for the output format, so Windows
backslashes and spaces work without manual editing. The generated config launches Node with the
installed CLI path; running `config` from an npx cache records that cache directory, so for a
stable generated config install the package globally (`npm install -g godot-agent-play@X.Y.Z`) or
run it from a release archive or checkout, or paste the pinned `npx` snippet above instead.

Windows (PowerShell):

```powershell
godot-agent-play config --client copilot --project C:\path\to\your\game --adapter res://AgentPlay/GameAdapter.gd
```

macOS/Linux (POSIX shell):

```bash
godot-agent-play config --client copilot --project /path/to/your/game --adapter res://AgentPlay/GameAdapter.gd
```

From a checkout, run the same command as
`node mcp-server/bin/godot-agent-play.js config ...`. Redirect stdout to create the file directly
(`... config --client vscode ... > .vscode/mcp.json`) or copy the block into the existing
JSON/TOML file.

| Option | Description |
| --- | --- |
| `--client <name>` | Required. Client format to print; see the table below. |
| `--project <dir>` | Godot project directory (default: current directory). Written as an absolute path. |
| `--adapter <res://...>` | Adapter script path; use this default no-addon mode unless you set `--bridge-scene` or `AGENT_PLAY_ADAPTER`. |
| `--runtime <res://...>` | Optional with `--adapter`: project-installed addon launcher such as `res://addons/agent_play/agent_play_bridge_main.gd` (`AGENT_PLAY_RUNTIME`). |
| `--bridge-scene <res://...>` | Editor-authored bridge scene path (`AGENT_PLAY_BRIDGE_SCENE`); mutually exclusive with `--adapter`. |
| `--godot <path>` | Adds `--godot <path>` to the generated args (use when the client cannot see Godot). |
| `--replays-dir <dir>` | Adds `--replays-dir <dir>` to the generated args (default is `<project>/.agent-play/replays`). |
| `--godot-arg <arg>` | Repeatable; adds `--godot-arg <arg>` to the generated args (for example `--godot-arg=--fixed-fps --godot-arg=60` for a fixed process step). |
| `--node <path>` | Node executable written to the config (default: the absolute path of the Node running the command). |

The default `--node` is the absolute path of the Node executable that runs the command, so desktop
clients launched outside your shell still find Node. Pass `--node node` to use `node` from the
client's `PATH` instead. The server still finds Godot through the standard resolution order unless
`--godot` is included: `GODOT_BIN`/`GODOT_PATH`/`GODOT` in the client's environment, the default
Windows console path, then `godot` on `PATH`.

Godot 4.3 or newer is required, in standard or .NET builds on Windows, Linux and macOS. Older
engines are rejected by the bridge with a clear startup error.

| Client | `--client` | Config file | Top-level key |
| --- | --- | --- | --- |
| VS Code Copilot (portable) | `copilot` | `.mcp.json` at the workspace root or `~/.copilot/mcp-config.json` | `mcpServers` |
| VS Code (editor-managed) | `vscode` | `.vscode/mcp.json` or the user-profile `mcp.json` | `servers` |
| Claude Code | `claude-code` | `.mcp.json` at the project root | `mcpServers` |
| Claude Desktop | `claude-desktop` | `claude_desktop_config.json` | `mcpServers` |
| OpenAI Codex CLI | `codex` | `~/.codex/config.toml` or `.codex/config.toml` | `[mcp_servers.godot-agent-play]` |
| Cursor | `cursor` | `.cursor/mcp.json` or `~/.cursor/mcp.json` | `mcpServers` |
| Windsurf | `windsurf` | `~/.codeium/windsurf/mcp_config.json` | `mcpServers` |
| Cline | `cline` | `cline_mcp_settings.json` in VS Code globalStorage | `mcpServers` |
| Any stdio MCP client | `generic` | wherever the client keeps `mcpServers` | `mcpServers` |

Aliases: `github-copilot` and `copilot-cli` map to `copilot`, `vs-code` maps to `vscode`,
`claude` maps to `claude-code`, and `codex-cli` maps to `codex`.

## VS Code Copilot

`--client copilot` prints the portable `mcpServers` format. Save the output as `.mcp.json` at the
workspace root, or merge the `godot-agent-play` entry into the Copilot user config
`~/.copilot/mcp-config.json` (`$COPILOT_HOME/mcp-config.json` when `COPILOT_HOME` is set).

```json
{
  "mcpServers": {
    "godot-agent-play": {
      "type": "stdio",
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\path\\to\\godot-agent-play\\mcp-server\\bin\\godot-agent-play.js",
        "--project",
        "C:\\path\\to\\your\\game",
        "--adapter",
        "res://AgentPlay/GameAdapter.gd"
      ]
    }
  }
}
```

VS Code also reads editor-managed MCP configuration in `.vscode/mcp.json` (workspace) or the
user-profile `mcp.json`. That format uses a top-level `servers` object and requires
`"type": "stdio"` on every server; generate it with `--client vscode`:

```json
{
  "servers": {
    "godot-agent-play": {
      "type": "stdio",
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\path\\to\\godot-agent-play\\mcp-server\\bin\\godot-agent-play.js",
        "--project",
        "C:\\path\\to\\your\\game",
        "--adapter",
        "res://AgentPlay/GameAdapter.gd"
      ]
    }
  }
}
```

Verify in VS Code: open the MCP Servers view (or **Chat: Open Customizations** → **MCP Servers**)
and confirm `godot-agent-play` is running and lists the seven tools. Newer VS Code Copilot builds
read the portable workspace `.mcp.json`; `.vscode/mcp.json` remains the editor-managed location.

## Claude Code

`--client claude-code` prints the project `.mcp.json` format (top-level `mcpServers` with
`"type": "stdio"`). Save it as `.mcp.json` at the project root; Claude Code reads it at startup and
asks you to approve project-scoped servers.

```json
{
  "mcpServers": {
    "godot-agent-play": {
      "type": "stdio",
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\path\\to\\godot-agent-play\\mcp-server\\bin\\godot-agent-play.js",
        "--project",
        "C:\\path\\to\\your\\game",
        "--adapter",
        "res://AgentPlay/GameAdapter.gd"
      ]
    }
  }
}
```

You can register the same command without editing files (use `--scope user` to make it available in
all projects instead of `.mcp.json`):

Windows (PowerShell):

```powershell
claude mcp add --scope project godot-agent-play -- "C:\Program Files\nodejs\node.exe" "C:\path\to\godot-agent-play\mcp-server\bin\godot-agent-play.js" --project "C:\path\to\your\game" --adapter "res://AgentPlay/GameAdapter.gd"
```

POSIX:

```bash
claude mcp add --scope project godot-agent-play -- node /path/to/godot-agent-play/mcp-server/bin/godot-agent-play.js --project /path/to/your/game --adapter "res://AgentPlay/GameAdapter.gd"
```

Verify with `claude mcp list` (or `/mcp` inside a session) and confirm the server is connected and
exposes the seven tools.

## Claude Desktop

`--client claude-desktop` prints an `mcpServers` entry. Merge it into
`claude_desktop_config.json`:

- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "godot-agent-play": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\path\\to\\godot-agent-play\\mcp-server\\bin\\godot-agent-play.js",
        "--project",
        "C:\\path\\to\\your\\game",
        "--adapter",
        "res://AgentPlay/GameAdapter.gd"
      ]
    }
  }
}
```

Fully quit and relaunch Claude Desktop after editing; closing the window is not enough. The server
appears in the tools menu of the composer with the seven tools.

## OpenAI Codex CLI

`--client codex` prints a TOML table for `~/.codex/config.toml` or `.codex/config.toml` in a trusted
project:

```toml
[mcp_servers.godot-agent-play]
command = "C:\\Program Files\\nodejs\\node.exe"
args = [
  "C:\\path\\to\\godot-agent-play\\mcp-server\\bin\\godot-agent-play.js",
  "--project",
  "C:\\path\\to\\your\\game",
  "--adapter",
  "res://AgentPlay/GameAdapter.gd"
]
```

TOML basic strings treat backslashes as escapes, so Windows paths must be doubled (the generator
does this for you). Manage or inspect servers with the `codex mcp` command.

## Cursor

`--client cursor` prints an `mcpServers` entry. Save it as `.cursor/mcp.json` at the project root or
merge it into `~/.cursor/mcp.json` for all projects:

```json
{
  "mcpServers": {
    "godot-agent-play": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\path\\to\\godot-agent-play\\mcp-server\\bin\\godot-agent-play.js",
        "--project",
        "C:\\path\\to\\your\\game",
        "--adapter",
        "res://AgentPlay/GameAdapter.gd"
      ]
    }
  }
}
```

Reload MCP servers from Cursor settings (or restart Cursor) and confirm `godot-agent-play` is active
with the seven tools.

## Windsurf

`--client windsurf` prints an `mcpServers` entry for `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "godot-agent-play": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\path\\to\\godot-agent-play\\mcp-server\\bin\\godot-agent-play.js",
        "--project",
        "C:\\path\\to\\your\\game",
        "--adapter",
        "res://AgentPlay/GameAdapter.gd"
      ]
    }
  }
}
```

Refresh servers from the Cascade MCP panel (plug icon → refresh) and confirm the seven tools are
listed.

## Cline

`--client cline` prints an `mcpServers` entry. Paste the `godot-agent-play` entry into Cline's MCP
settings JSON (MCP Servers panel → Configure MCP Servers), or edit
`cline_mcp_settings.json` in the VS Code globalStorage folder of the extension
`saoudrizwan.claude-dev`:

- Windows: `%APPDATA%\Code\User\globalStorage\saoudrizwan.claude-dev\settings\cline_mcp_settings.json`
- macOS: `~/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json`
- Linux: `~/.config/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json`

```json
{
  "mcpServers": {
    "godot-agent-play": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\path\\to\\godot-agent-play\\mcp-server\\bin\\godot-agent-play.js",
        "--project",
        "C:\\path\\to\\your\\game",
        "--adapter",
        "res://AgentPlay/GameAdapter.gd"
      ]
    }
  }
}
```

Cline reconnects when the settings file is saved; confirm the server is green and lists the seven
tools.

## Generic stdio client

`--client generic` prints the minimal `mcpServers` object (no client-specific fields) accepted by
most MCP clients that support stdio servers:

```json
{
  "mcpServers": {
    "godot-agent-play": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\path\\to\\godot-agent-play\\mcp-server\\bin\\godot-agent-play.js",
        "--project",
        "C:\\path\\to\\your\\game",
        "--adapter",
        "res://AgentPlay/GameAdapter.gd"
      ]
    }
  }
}
```

The server only speaks newline-delimited JSON-RPC over stdin/stdout and opens no network ports. Do
not expose it through a network transport; see [security.md](security.md).

## Verify a connection

Every documented config launches the same CLI:

```text
npx -y godot-agent-play@X.Y.Z --project <game-dir> --adapter <res://AgentPlay/GameAdapter.gd>
```

Use `godot-agent-play ...` after a global `npm install -g godot-agent-play@X.Y.Z`, or
`node <repo>/mcp-server/bin/godot-agent-play.js ...` from a checkout. Add
`--runtime res://addons/agent_play/agent_play_bridge_main.gd` when pinning the addon runtime,
or use `--bridge-scene <res://...>` for an editor-authored scene instead of `--adapter`.

A healthy connection answers `initialize` and returns these seven tools from `tools/list`:
`reset`, `observe`, `step`, `run_until`, `list_scenarios`, `save_replay`, `load_replay`.

The repository tests generate every client format, parse it back to command and args, start the MCP
server from that config outside the repository directory and assert the `tools/list` result. Run
them after changing the generator or the server:

```powershell
node --test mcp-server/test/unit.test.mjs
$env:GODOT_BIN = "C:\Godot\4.8.0mono\Godot_v4.8-stable_mono_win64_console.exe"
node --test mcp-server/test/integration.test.mjs
```

```bash
node --test mcp-server/test/unit.test.mjs
GODOT_BIN=godot node --test mcp-server/test/integration.test.mjs
```

The integration tests need Godot 4.3 or newer.

## Agent usage guide

Paste the snippet below into your game's `AGENTS.md` (or a client rule/prompt) so an agent uses the
server deterministically:

````markdown
## godot-agent-play MCP

The `godot-agent-play` MCP server drives this Godot game headlessly and deterministically.

- Call `list_scenarios` first and prefer declared scenarios (id, seed, policy, condition, `timeoutMs`
  and/or `maxTicks`). Prefer `maxTicks` for long or reproducibility-sensitive runs; pass it to
  `run_until` (or rely on the scenario's budget) instead of depending on wall-clock time.
- Start a run with `reset` and the scenario seed; run it with `run_until` using the scenario's
  policy, options and condition. Use `step` only for explicit per-tick actions.
- Modal choices such as level-up drafts are exposed as a non-empty `choices` array in the
  observation (`[{id, label?, description?}]`). Select one with a top-level `choice` action field:
  either the zero-based index or the option `id` (for example `{"choice": 0}` or
  `{"choice": "rapid"}`). `run_until` keeps stepping while choices are pending so policies can
  answer them; an action without `choice` leaves the draft pending.
- Always confirm determinism with `save_replay` followed by `load_replay`; require `matches: true`
  and `firstDifference: null`. If a replay diverges or is rejected, run
  `godot-agent-play replay-diff <a.json> <b.json>` (optionally with `--schema` or
  `--project`/`--adapter`) to inspect metadata, seed, input and the first observation's
  field-level differences before re-recording.
- Do not assume wall-clock timing or real frame deltas: gameplay advances fixed physics ticks and is
  paused between calls. `run_until` stops with `outcome` `condition`, `halted`, `maxTicks` or
  `timeout` and reports `ticksRun` and `elapsedMs`; check the outcome instead of assuming success.
- Read the tool descriptions for the manifest's metrics, action fields, policies and option schemas
  before writing conditions, actions or policy options.
````
