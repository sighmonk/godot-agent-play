import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildClientConfig, CLIENT_NAMES, resolveClientName } from "./clients.js";
import { isPathIgnored } from "./ignore.js";
import { SERVER_VERSION } from "./protocol.js";
import {
  DEFAULT_ADAPTER_DIR,
  DEFAULT_ADAPTER_NAME,
  renderAdapterSource,
  renderReadme,
  ScaffoldError,
  validateAdapterName,
} from "./scaffold.js";

const GIT_IGNORE_ENTRY = ".agent-play/";

function renderInitReadme(className, clientConfigName, clientHint) {
  const base = renderReadme(className).trimEnd();
  return `${base}

## 6. MCP client snippet and diagnostics

- A starter MCP client snippet for the selected client is written to \`${clientConfigName}\`.
  ${clientHint}
- Run \`godot-agent-play doctor --project <project> --adapter res://AgentPlay/${className}.gd\`
  to verify Node.js, Godot, the project, the adapter, the bridge handshake, the manifest and
  the replay directory. Add \`--json\` for machine-readable output.
- Keep \`.agent-play/\` in \`.gitignore\` so local replays are never committed.
`;
}

function ensureGitIgnore(projectDir) {
  const path = join(projectDir, ".gitignore");
  if (existsSync(path) && !statSync(path).isFile()) {
    throw new ScaffoldError(`Cannot update git ignore entry; ${path} is not a file.`);
  }
  const existed = existsSync(path);
  const existing = existed ? readFileSync(path, "utf8") : "";
  if (isPathIgnored(".agent-play/replays", existing)) {
    return { path, entry: GIT_IGNORE_ENTRY, action: "present" };
  }
  let next = existing;
  if (next.length > 0 && !next.endsWith("\n")) {
    next += "\n";
  }
  next += `${GIT_IGNORE_ENTRY}\n`;
  writeFileSync(path, next, "utf8");
  return { path, entry: GIT_IGNORE_ENTRY, action: existed ? "appended" : "created" };
}

export function initProject(options = {}) {
  const projectDir = resolve(options.projectDir ?? process.cwd());
  const projectFile = resolve(projectDir, "project.godot");
  if (!existsSync(projectFile) || !statSync(projectFile).isFile()) {
    throw new ScaffoldError(`Not a Godot project (project.godot not found): ${projectDir}`);
  }
  const className = validateAdapterName(options.name ?? DEFAULT_ADAPTER_NAME);
  const requestedClient = options.client ?? "generic";
  const client = resolveClientName(requestedClient);
  if (!client) {
    throw new ScaffoldError(
      `Unknown client '${requestedClient}'. Supported clients: ${CLIENT_NAMES.join(", ")}.`,
    );
  }
  const targetDir = resolve(projectDir, DEFAULT_ADAPTER_DIR);
  if (existsSync(targetDir) && !statSync(targetDir).isDirectory()) {
    throw new ScaffoldError(`Cannot create adapter directory; a file exists at ${targetDir}`);
  }
  const adapterPath = `res://${DEFAULT_ADAPTER_DIR}/${className}.gd`;
  const gitIgnorePath = join(projectDir, ".gitignore");
  if (existsSync(gitIgnorePath) && !statSync(gitIgnorePath).isFile()) {
    throw new ScaffoldError(`Cannot update git ignore entry; ${gitIgnorePath} is not a file.`);
  }
  const clientConfig = buildClientConfig({
    client,
    projectDir,
    adapterPath,
    nodePath: process.execPath,
  });
  const clientConfigName = client === "codex" ? "mcp-client-config.toml" : "mcp-client-config.json";
  const files = [
    { name: `${className}.gd`, kind: "adapter", content: renderAdapterSource(className) },
    {
      name: "README.md",
      kind: "readme",
      content: renderInitReadme(className, clientConfigName, clientConfig.hint),
    },
    { name: clientConfigName, kind: "client-config", content: clientConfig.text },
  ];
  const conflicts = files
    .filter((file) => existsSync(join(targetDir, file.name)))
    .map((file) => join(targetDir, file.name));
  if (conflicts.length > 0 && !options.force) {
    throw new ScaffoldError(
      `Refusing to overwrite existing files: ${conflicts.join(", ")}. ` +
        "Rerun with --force to replace them.",
    );
  }

  mkdirSync(targetDir, { recursive: true });
  const written = [];
  for (const file of files) {
    const path = join(targetDir, file.name);
    const existed = existsSync(path);
    writeFileSync(path, file.content, "utf8");
    written.push({
      path,
      relativePath: `${DEFAULT_ADAPTER_DIR}/${file.name}`,
      kind: file.kind,
      action: existed ? "overwritten" : "created",
    });
  }
  const gitIgnore = ensureGitIgnore(projectDir);
  const clientConfigPath = join(targetDir, clientConfigName);
  return {
    ok: true,
    command: "init",
    version: SERVER_VERSION,
    projectDir,
    targetDir,
    adapterName: className,
    adapterPath,
    client,
    clientConfig: {
      path: clientConfigPath,
      relativePath: `${DEFAULT_ADAPTER_DIR}/${clientConfigName}`,
      format: clientConfig.format,
      hint: clientConfig.hint,
      text: clientConfig.text,
    },
    readmePath: join(targetDir, "README.md"),
    files: written,
    gitIgnore,
    nextSteps: [
      `Replace the TODO markers in ${adapterPath} with your game rules.`,
      `Check the setup: godot-agent-play doctor --project "${projectDir}" --adapter ${adapterPath}`,
      `Start the MCP server: godot-agent-play --project "${projectDir}" --adapter ${adapterPath}`,
      `Merge the client snippet from ${clientConfigPath} into your MCP client config (see docs/clients.md).`,
      `Optional addon runtime: godot-agent-play install-addon "${projectDir}", then pass --runtime res://addons/agent_play/agent_play_bridge_main.gd.`,
      `Optional bridge scene: follow the exact Godot editor steps in ${join(targetDir, "README.md")} and use --bridge-scene res://AgentPlay/Bridge.tscn.`,
    ],
  };
}

export function formatInitInstructions(result) {
  const actionLabels = {
    created: "created",
    appended: "added",
    present: "already present",
    overwritten: "overwritten",
  };
  const lines = [
    `Initialized godot-agent-play ${result.version} starter files in ${result.targetDir}`,
    "",
    "Files:",
    ...result.files.map(
      (file) => `  - ${file.action} ${file.path} (${file.kind})`,
    ),
    "Git ignore:",
    `  - ${actionLabels[result.gitIgnore.action]} ${result.gitIgnore.entry} in ${result.gitIgnore.path}`,
    `Client snippet (${result.client}):`,
    `  - ${result.clientConfig.path}`,
    `  - ${result.clientConfig.hint}`,
    "",
    "Next steps:",
    ...result.nextSteps.map((step, index) => `  ${index + 1}. ${step}`),
    "",
  ];
  return lines.join("\n");
}
