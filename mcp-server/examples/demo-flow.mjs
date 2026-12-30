// End-to-end stdio MCP demo against the reference fixture: list scenarios, start a seeded run,
// drive the policy to the first kill, save the replay and verify it byte-for-byte.
//
// Usage: node mcp-server/examples/demo-flow.mjs [--godot <path>] [--replays-dir <dir>]
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const cliPath = join(packageRoot, "mcp-server", "bin", "godot-agent-play.js");

function parseArgs(argv) {
  const result = { godot: "", replaysDir: "" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--godot" && i + 1 < argv.length) {
      result.godot = argv[++i];
    } else if (arg === "--replays-dir" && i + 1 < argv.length) {
      result.replaysDir = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node mcp-server/examples/demo-flow.mjs [--godot <path>] [--replays-dir <dir>]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return result;
}

function startMcpServer(options) {
  const args = [
    cliPath,
    "--project",
    packageRoot,
    "--adapter",
    "res://Fixture/FixtureAdapter.gd",
  ];
  if (options.godot) {
    args.push("--godot", options.godot);
  }
  if (options.replaysDir) {
    args.push("--replays-dir", options.replaysDir);
  }

  const child = spawn(process.execPath, args, {
    cwd: packageRoot,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let buffer = "";
  let stderr = "";
  let nextId = 1;
  const pending = new Map();
  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      for (const entry of pending.values()) {
        entry.reject(new Error(`MCP server exited (code=${code}, signal=${signal}): ${stderr.trim()}`));
      }
      pending.clear();
      resolve({ code, signal });
    });
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) {
          entry.reject(new Error(`JSON-RPC error ${message.error.code}: ${message.error.message}`));
        } else {
          entry.resolve(message.result);
        }
      }
    }
  });

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
        if (error) {
          pending.delete(id);
          reject(error);
        }
      });
    });
  }

  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5000);
    timer.unref?.();
    await exitPromise;
    clearTimeout(timer);
  }

  return { request, notify, close };
}

async function callTool(client, name, args = {}) {
  const result = await client.request("tools/call", { name, arguments: args });
  if (result.isError) {
    throw new Error(`${name} failed: ${result.content?.[0]?.text ?? JSON.stringify(result)}`);
  }
  return result.structuredContent;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const client = startMcpServer(options);
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "godot-agent-play-demo", version: "0.1.0" },
    });
    client.notify("notifications/initialized");
    console.log(
      `connected: ${init.serverInfo.name} ${init.serverInfo.version} (protocol ${init.protocolVersion})`,
    );

    const listed = await client.request("tools/list");
    const names = listed.tools.map((tool) => tool.name);
    console.log(`tools/list: ${names.length} tools — ${names.join(", ")}`);

    const scenarioList = await callTool(client, "list_scenarios");
    const firstKill = scenarioList.scenarios.find((scenario) => scenario.id === "first-kill");
    if (!firstKill) throw new Error("The fixture manifest declares no 'first-kill' scenario.");
    console.log(
      `list_scenarios: ${scenarioList.scenarios
        .map((scenario) => {
          const budgets = [];
          if (scenario.timeoutMs !== undefined) budgets.push(`${scenario.timeoutMs} ms`);
          if (scenario.maxTicks !== undefined) budgets.push(`${scenario.maxTicks} ticks`);
          return `${scenario.id} (seed ${scenario.seed}, policy ${scenario.policy}, ${budgets.join(" / ")})`;
        })
        .join("; ")}`,
    );

    const reset = await callTool(client, "reset", { seed: firstKill.seed });
    console.log(
      `reset seed=${reset.seed}: tick=${reset.tick} state=${reset.observation.state} time=${reset.observation.timeSeconds}`,
    );
    const observed = await callTool(client, "observe");
    console.log(
      `observe: tick=${observed.tick} state=${observed.observation.state} ` +
        `player=${observed.observation.player.x},${observed.observation.player.z}`,
    );

    const runArgs = {
      condition: firstKill.condition,
      policy: firstKill.policy,
      timeoutMs: firstKill.timeoutMs,
    };
    if (firstKill.options) runArgs.options = firstKill.options;
    const run = await callTool(client, "run_until", runArgs);
    console.log(
      `run_until first-kill: reached=${run.reached} outcome=${run.outcome} ticksRun=${run.ticksRun} ` +
        `kills=${run.observation.kills} time=${run.observation.timeSeconds}`,
    );

    const saved = await callTool(client, "save_replay", { name: "demo-first-kill" });
    console.log(
      `save_replay demo-first-kill: seed=${saved.seed} ticks=${saved.ticks} observations=${saved.observations}`,
    );

    const loaded = await callTool(client, "load_replay", { name: "demo-first-kill" });
    console.log(
      `load_replay demo-first-kill: matches=${loaded.matches} ` +
        `firstDifference=${JSON.stringify(loaded.firstDifference)} ticks=${loaded.ticks} ` +
        `observations=${loaded.observations}`,
    );
    if (loaded.matches !== true || loaded.firstDifference !== null) {
      throw new Error(`Replay verification failed: ${JSON.stringify(loaded.firstDifference)}`);
    }
    console.log("PASS: replay verified byte-for-byte");
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
