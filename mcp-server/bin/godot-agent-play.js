#!/usr/bin/env node
import { createInterface } from "node:readline";
import {
  CliError,
  formatInstallInstructions,
  installAddon,
  parseCliArgs,
  usage,
} from "../src/cli.js";
import { buildClientConfig } from "../src/clients.js";
import { SERVER_VERSION } from "../src/protocol.js";
import { runReplayDiffCommand } from "../src/replay-diff.js";
import { formatScaffoldInstructions, initAdapter, ScaffoldError } from "../src/scaffold.js";
import { createAgentPlayServer } from "../src/server.js";
import { runTestCommand } from "../src/test-runner.js";
import { verifyReplay } from "../src/verify.js";

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`${error.message}\n\n${usage()}`);
      process.exit(process.argv[2] === "replay-diff" ? 2 : 1);
    }
    throw error;
  }

  if (parsed.command === "help") {
    process.stdout.write(usage());
    return;
  }
  if (parsed.command === "version") {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }
  if (parsed.command === "config") {
    const config = buildClientConfig(parsed);
    process.stdout.write(config.text);
    process.stderr.write(`${config.hint}\n`);
    return;
  }
  if (parsed.command === "test") {
    process.exitCode = await runTestCommand(parsed);
    return;
  }
  if (parsed.command === "init-adapter") {
    try {
      const result = initAdapter(parsed);
      process.stdout.write(formatScaffoldInstructions(result));
    } catch (error) {
      if (error instanceof ScaffoldError) {
        process.stderr.write(`${error.message}\n`);
        process.exit(1);
      }
      throw error;
    }
    return;
  }
  if (parsed.command === "install-addon") {
    try {
      const result = installAddon(parsed);
      process.stdout.write(formatInstallInstructions(result));
    } catch (error) {
      if (error instanceof CliError) {
        process.stderr.write(`${error.message}\n`);
        process.exit(1);
      }
      throw error;
    }
    return;
  }
  if (parsed.command === "verify-replay") {
    try {
      const result = await verifyReplay(parsed);
      if (!result.matches) {
        const difference = result.firstDifference ?? {};
        process.stdout.write(
          `FAIL verify-replay ${result.file} repeat=${result.repeat}/${result.repeats} ` +
            `mode=${result.mode} mismatch at tick ${difference.tick ?? "?"}\n`,
        );
        process.stdout.write(`expected: ${difference.expected ?? ""}\n`);
        process.stdout.write(`actual: ${difference.actual ?? ""}\n`);
        process.exit(2);
      }
      const warningCount = result.auditWarnings.length;
      const warningText = warningCount > 0 ? ` auditWarnings=${warningCount}` : "";
      process.stdout.write(
        `PASS verify-replay ${result.file} seed=${result.seed} ticks=${result.ticks} ` +
          `repeats=${result.repeats} mode=${result.mode}${warningText}\n`,
      );
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
    return;
  }
  if (parsed.command === "replay-diff") {
    process.exitCode = await runReplayDiffCommand(parsed);
    return;
  }

  const server = createAgentPlayServer(parsed);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (line.trim().length > 0) {
      void server.handleLine(line);
    }
  });
  input.on("close", () => {
    void server.shutdown().finally(() => process.exit(0));
  });
  process.on("SIGINT", () => {
    void server.shutdown().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void server.shutdown().finally(() => process.exit(0));
  });
}

main().catch((error) => {
  process.stderr.write(
    `[godot-agent-play] fatal: ${error instanceof Error ? error.stack : error}\n`,
  );
  process.exit(1);
});
