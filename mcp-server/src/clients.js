import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CLI_PATH = resolve(PACKAGE_ROOT, "mcp-server", "bin", "godot-agent-play.js");
export const SERVER_KEY = "godot-agent-play";

export const CLIENT_NAMES = [
  "copilot",
  "vscode",
  "claude-code",
  "claude-desktop",
  "codex",
  "cursor",
  "windsurf",
  "cline",
  "generic",
];

const CLIENT_ALIASES = new Map([
  ["copilot", "copilot"],
  ["github-copilot", "copilot"],
  ["copilot-cli", "copilot"],
  ["vscode", "vscode"],
  ["vs-code", "vscode"],
  ["claude", "claude-code"],
  ["claude-code", "claude-code"],
  ["claude-desktop", "claude-desktop"],
  ["codex", "codex"],
  ["codex-cli", "codex"],
  ["cursor", "cursor"],
  ["windsurf", "windsurf"],
  ["cline", "cline"],
  ["generic", "generic"],
]);

const CLIENT_HINTS = {
  copilot:
    "Add this to .mcp.json at the workspace root or to the Copilot user config (~/.copilot/mcp-config.json).",
  vscode: "Add this to .vscode/mcp.json in your workspace or to the user-profile mcp.json.",
  "claude-code": "Add this to .mcp.json at your project root (Claude Code project scope).",
  "claude-desktop":
    "Merge this into claude_desktop_config.json (%APPDATA%\\Claude on Windows, " +
    "~/Library/Application Support/Claude on macOS, ~/.config/Claude on Linux) and restart Claude Desktop.",
  codex: "Add this to ~/.codex/config.toml or to .codex/config.toml in a trusted project.",
  cursor: "Add this to .cursor/mcp.json at your project root or to ~/.cursor/mcp.json.",
  windsurf: "Add this to ~/.codeium/windsurf/mcp_config.json.",
  cline:
    "Add this to Cline's MCP settings (cline_mcp_settings.json); see docs/clients.md for the location per OS.",
  generic: "Add this mcpServers entry to any MCP client that supports stdio servers.",
};

export function resolveClientName(name) {
  if (typeof name !== "string") {
    return null;
  }
  return CLIENT_ALIASES.get(name.trim().toLowerCase()) ?? null;
}

export function buildServerInvocation(options) {
  const command = options.nodePath || process.execPath;
  const args = [CLI_PATH, "--project", options.projectDir];
  if (options.adapterPath) {
    args.push("--adapter", options.adapterPath);
    if (options.runtimePath) {
      args.push("--runtime", options.runtimePath);
    }
  } else if (options.bridgeScene) {
    args.push("--bridge-scene", options.bridgeScene);
  }
  if (options.godotPath) {
    args.push("--godot", options.godotPath);
  }
  if (options.replaysDir) {
    args.push("--replays-dir", options.replaysDir);
  }
  for (const godotArg of options.godotArgs ?? []) {
    args.push("--godot-arg", godotArg);
  }
  return { command, args };
}

function jsonConfig(topLevelKey, server) {
  return `${JSON.stringify({ [topLevelKey]: { [SERVER_KEY]: server } }, null, 2)}\n`;
}

function tomlString(value) {
  return JSON.stringify(value);
}

function codexToml({ command, args }) {
  const lines = [
    `[mcp_servers.${SERVER_KEY}]`,
    `command = ${tomlString(command)}`,
    "args = [",
    ...args.map((arg, index) => `  ${tomlString(arg)}${index === args.length - 1 ? "" : ","}`),
    "]",
  ];
  return `${lines.join("\n")}\n`;
}

export function buildClientConfig(options) {
  const client = resolveClientName(options.client);
  if (!client) {
    throw new Error(`Unsupported MCP client: ${options.client}`);
  }
  const invocation = buildServerInvocation(options);
  const hint = CLIENT_HINTS[client];
  if (client === "codex") {
    return { client, format: "toml", text: codexToml(invocation), hint };
  }
  if (client === "vscode") {
    const server = { type: "stdio", ...invocation };
    return { client, format: "json", text: jsonConfig("servers", server), hint };
  }
  if (client === "copilot" || client === "claude-code") {
    const server = { type: "stdio", ...invocation };
    return { client, format: "json", text: jsonConfig("mcpServers", server), hint };
  }
  return { client, format: "json", text: jsonConfig("mcpServers", invocation), hint };
}
