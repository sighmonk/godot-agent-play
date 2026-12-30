import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { AgentPlayBridge } from "./bridge.js";
import { buildCapabilities } from "./capabilities.js";
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  DEFAULT_RUN_UNTIL_TIMEOUT_MS,
  MAX_REPLAY_TICKS,
  MAX_RUN_UNTIL_TICKS,
  MAX_RUN_UNTIL_TIMEOUT_MS,
  MAX_SAFE_SEED,
  MAX_STEP_TICKS,
  MIN_RUN_UNTIL_TIMEOUT_MS,
  PROTOCOL_VERSION,
  REPLAY_NAME_PATTERN,
  REPLAY_SCHEMA_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
} from "./protocol.js";

export class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

const METRIC_NAME_PATTERN = /^[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_\u0080-\u{10FFFF}]*$/u;

export function validateManifest(manifest) {
  if (!isPlainObject(manifest)) {
    throw new Error("Agent play bridge returned an invalid manifest.");
  }
  if (manifest.protocolVersion !== PROTOCOL_VERSION) {
    throw new Error(
      `Agent play manifest protocolVersion ${manifest.protocolVersion} is not supported; ` +
        `this server speaks protocol ${PROTOCOL_VERSION}.`,
    );
  }
  if (!Number.isInteger(manifest.observationSchemaVersion) || manifest.observationSchemaVersion <= 0) {
    throw new Error("Agent play manifest observationSchemaVersion must be a positive integer.");
  }
  if (!isNonEmptyString(manifest.name)) {
    throw new Error("Agent play manifest has no name.");
  }
  if (!isNonEmptyString(manifest.description)) {
    throw new Error("Agent play manifest has no description.");
  }
  if (!isPlainObject(manifest.actionSchema)) {
    throw new Error("Agent play manifest actionSchema must be a JSON object.");
  }
  if (!isPlainObject(manifest.observationSchema)) {
    throw new Error("Agent play manifest observationSchema must be a JSON object.");
  }
  if (!Array.isArray(manifest.metrics) || !Array.isArray(manifest.policies) || !Array.isArray(manifest.scenarios)) {
    throw new Error("Agent play manifest must declare metrics, policies and scenarios arrays.");
  }
  const metricNames = new Set();
  for (const metric of manifest.metrics) {
    if (!isPlainObject(metric) || !isNonEmptyString(metric.name)) {
      throw new Error("Agent play manifest has an invalid metric entry.");
    }
    if (metric.kind !== "number" && metric.kind !== "text") {
      throw new Error(`Agent play manifest metric '${metric.name}' has an invalid kind.`);
    }
    if (!METRIC_NAME_PATTERN.test(metric.name)) {
      throw new Error(`Agent play manifest metric '${metric.name}' must be an identifier.`);
    }
    const key = metric.name.toLowerCase();
    if (key === "and" || key === "or") {
      throw new Error(`Agent play manifest metric '${metric.name}' is a reserved condition keyword.`);
    }
    if (metricNames.has(key)) {
      throw new Error(`Agent play manifest has a duplicate metric '${metric.name}'.`);
    }
    if (!isNonEmptyString(metric.description)) {
      throw new Error(`Agent play manifest metric '${metric.name}' has no description.`);
    }
    metricNames.add(key);
  }
  const policyNames = new Set();
  for (const policy of manifest.policies) {
    if (!isPlainObject(policy) || !isNonEmptyString(policy.name)) {
      throw new Error("Agent play manifest has an invalid policy entry.");
    }
    if (!isNonEmptyString(policy.description)) {
      throw new Error(`Agent play manifest policy '${policy.name}' has no description.`);
    }
    if (
      policy.optionsSchema !== undefined &&
      policy.optionsSchema !== null &&
      !isPlainObject(policy.optionsSchema)
    ) {
      throw new Error(`Agent play manifest policy '${policy.name}' optionsSchema must be a JSON object.`);
    }
    const key = policy.name.toLowerCase();
    if (policyNames.has(key)) {
      throw new Error(`Agent play manifest has a duplicate policy '${policy.name}'.`);
    }
    policyNames.add(key);
  }
  if (manifest.defaultPolicy !== null && manifest.defaultPolicy !== undefined) {
    if (typeof manifest.defaultPolicy !== "string") {
      throw new Error("Agent play manifest defaultPolicy must be a string or null.");
    }
    if (
      manifest.defaultPolicy.trim() !== "" &&
      !policyNames.has(manifest.defaultPolicy.toLowerCase())
    ) {
      throw new Error(
        `Agent play manifest defaultPolicy '${manifest.defaultPolicy}' is not declared in policies.`,
      );
    }
  }
  const scenarioIds = new Set();
  for (const scenario of manifest.scenarios) {
    if (!isPlainObject(scenario) || !isNonEmptyString(scenario.id)) {
      throw new Error("Agent play manifest has an invalid scenario entry.");
    }
    const key = scenario.id.toLowerCase();
    if (scenarioIds.has(key)) {
      throw new Error(`Agent play manifest has a duplicate scenario '${scenario.id}'.`);
    }
    scenarioIds.add(key);
    if (!isNonEmptyString(scenario.description)) {
      throw new Error(`Agent play manifest scenario '${scenario.id}' has no description.`);
    }
    if (!isNonEmptyString(scenario.policy) || !policyNames.has(scenario.policy.toLowerCase())) {
      throw new Error(`Agent play manifest scenario '${scenario.id}' references an unknown policy.`);
    }
    if (
      !Number.isInteger(scenario.seed) ||
      scenario.seed < 0 ||
      scenario.seed > MAX_SAFE_SEED
    ) {
      throw new Error(`Agent play manifest scenario '${scenario.id}' seed must be a non-negative integer.`);
    }
    if (!isNonEmptyString(scenario.condition)) {
      throw new Error(`Agent play manifest scenario '${scenario.id}' has no condition.`);
    }
    const hasTimeoutMs = scenario.timeoutMs !== undefined && scenario.timeoutMs !== null;
    const hasMaxTicks = scenario.maxTicks !== undefined && scenario.maxTicks !== null;
    if (!hasTimeoutMs && !hasMaxTicks) {
      throw new Error(`Agent play manifest scenario '${scenario.id}' timeoutMs must be between 100 and 60000.`);
    }
    if (
      hasTimeoutMs &&
      (!Number.isInteger(scenario.timeoutMs) ||
        scenario.timeoutMs < 100 ||
        scenario.timeoutMs > 60000)
    ) {
      throw new Error(`Agent play manifest scenario '${scenario.id}' timeoutMs must be between 100 and 60000.`);
    }
    if (
      hasMaxTicks &&
      (!Number.isInteger(scenario.maxTicks) ||
        scenario.maxTicks < 1 ||
        scenario.maxTicks > MAX_RUN_UNTIL_TICKS)
    ) {
      throw new Error(
        `Agent play manifest scenario '${scenario.id}' maxTicks must be between 1 and ${MAX_RUN_UNTIL_TICKS}.`,
      );
    }
    if (
      scenario.options !== undefined &&
      scenario.options !== null &&
      !isPlainObject(scenario.options)
    ) {
      throw new Error(`Agent play manifest scenario '${scenario.id}' options must be a JSON object.`);
    }
  }
  return manifest;
}

function describeActionFields(actionSchema) {
  const properties = isPlainObject(actionSchema.properties) ? Object.keys(actionSchema.properties) : [];
  return properties.length > 0 ? ` Fields: ${properties.join(", ")}.` : "";
}

function describePolicies(manifest) {
  const policies = manifest.policies.map((policy) => {
    const description = typeof policy.description === "string" && policy.description !== ""
      ? `: ${policy.description}`
      : "";
    const options = isPlainObject(policy.optionsSchema)
      ? ` (options schema: ${JSON.stringify(policy.optionsSchema)})`
      : "";
    return `${policy.name}${description}${options}`;
  });
  const fallback = manifest.defaultPolicy ? ` Default policy: ${manifest.defaultPolicy}.` : " No default policy.";
  return `${policies.length > 0 ? `Policies: ${policies.join("; ")}.` : "No policies declared."}${fallback}`;
}

function describeMetrics(manifest) {
  return manifest.metrics
    .map((metric) => `${metric.name} (${metric.kind}${metric.description ? `: ${metric.description}` : ""})`)
    .join("; ");
}

const CHOICES_HINT =
  "Observation JSON may include a non-empty 'choices' array of pending options " +
  "({id, label?, description?}); select one with a top-level 'choice' action field " +
  "(zero-based index or option id) to continue past modal choices such as level-up drafts.";

export function buildTools(manifest) {
  const actionSchema = manifest.actionSchema;
  const actionFields = describeActionFields(actionSchema);
  const metricsText = describeMetrics(manifest);
  const policiesText = describePolicies(manifest);
  const runUntilProperties = {
    condition: {
      type: "string",
      description:
        'Stop condition over adapter metrics, e.g. "time >= 2 or state != Running". ' +
        `Metrics: ${metricsText}.`,
    },
    timeoutMs: {
      type: "integer",
      minimum: MIN_RUN_UNTIL_TIMEOUT_MS,
      maximum: MAX_RUN_UNTIL_TIMEOUT_MS,
      description:
        `Wall-clock timeout in milliseconds (${MIN_RUN_UNTIL_TIMEOUT_MS}..${MAX_RUN_UNTIL_TIMEOUT_MS}; ` +
        `default ${DEFAULT_RUN_UNTIL_TIMEOUT_MS} when maxTicks is omitted). ` +
        "When maxTicks is set and timeoutMs is omitted, only the tick budget applies.",
    },
    maxTicks: {
      type: "integer",
      minimum: 1,
      maximum: MAX_RUN_UNTIL_TICKS,
      description:
        `Tick budget (1..${MAX_RUN_UNTIL_TICKS}): stop with outcome 'maxTicks' after this many ` +
        "simulation ticks. Use instead of timeoutMs for wall-clock-independent runs, or alongside " +
        "it (whichever limit is reached first).",
    },
    trace: {
      type: "boolean",
      description: "Include the observations captured during this run in the result.",
    },
  };
  if (manifest.policies.length > 0) {
    const defaultPolicy = manifest.defaultPolicy ? ` Default: ${manifest.defaultPolicy}.` : "";
    runUntilProperties.policy = {
      type: "string",
      enum: manifest.policies.map((policy) => policy.name),
      description: `Policy used to choose an action each tick.${defaultPolicy}`,
    };
    runUntilProperties.options = {
      type: "object",
      additionalProperties: true,
      description: "Policy options object matching the chosen policy's options schema in the policy description.",
    };
  }

  return [
    {
      name: "reset",
      description:
        `Start a fresh seeded run in the headless agent play harness for '${manifest.name}' ` +
        "(stopping any active run) and return the tick-0 observation. Simulation ticks are fixed " +
        "physics ticks driven in real time; the run stays frozen until a step or run_until call.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          seed: {
            type: "integer",
            minimum: 0,
            maximum: MAX_SAFE_SEED,
            description: "Deterministic run seed.",
          },
        },
        required: ["seed"],
      },
    },
    {
      name: "observe",
      description:
        "Return the latest observation of the active run without advancing the simulation. " +
        `Observation fields are adapter-defined (observation schema version ${manifest.observationSchemaVersion}); ` +
        `${CHOICES_HINT} Condition metrics: ${metricsText}.`,
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
    },
    {
      name: "step",
      description:
        "Advance the active run by fixed ticks with explicit actions. Pass one action object and optional " +
        "ticks (1..1200, default 1) to repeat it, or an actions array with one action per tick (a one-entry " +
        "array may be repeated with ticks). Set trace=true to also return the per-tick observations." +
        actionFields +
        ` ${CHOICES_HINT}`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          actions: {
            description: "One action object (repeated for ticks) or an array of per-tick action objects.",
            oneOf: [
              actionSchema,
              { type: "array", items: actionSchema, minItems: 1, maxItems: MAX_STEP_TICKS },
            ],
          },
          ticks: { type: "integer", minimum: 1, maximum: MAX_STEP_TICKS },
          trace: { type: "boolean", description: "Include the observations captured during this step." },
        },
        required: ["actions"],
      },
    },
    {
      name: "run_until",
      description:
        "Drive the active run with a deterministic adapter policy until a condition holds, the run halts " +
        "(the adapter stops running and no choice is pending), maxTicks is reached, or timeoutMs elapses. " +
        `Outcomes are 'condition', 'halted', 'maxTicks' and 'timeout'; the result reports ticksRun and ` +
        `elapsedMs. ${CHOICES_HINT} Policies receive the observation with parsed 'choices'; run_until keeps ` +
        `stepping while choices are pending so the policy can answer with a choice action. ${policiesText} ` +
        "Conditions are boolean expressions over adapter metrics using comparison operators with and/or " +
        `and parentheses. Metrics: ${metricsText}.`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: runUntilProperties,
        required: ["condition"],
      },
    },
    {
      name: "list_scenarios",
      description:
        "List predefined deterministic scenarios declared by the adapter (id, description, seed, policy, " +
        "condition, timeoutMs and/or maxTicks, optional options) that can be run with reset + run_until.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
    },
    {
      name: "save_replay",
      description:
        `Save the active run as a deterministic schemaVersion ${REPLAY_SCHEMA_VERSION} replay (adapter, ` +
        "protocol, observation schema and manifest metadata plus seed, normalized per-tick actions and " +
        "canonical observation trace) to the configured replays directory (.agent-play/replays under the " +
        "project by default).",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: {
            type: "string",
            pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
            description: "Replay name (letters, digits, dot, underscore, dash; becomes <name>.json).",
          },
        },
        required: ["name"],
      },
    },
    {
      name: "load_replay",
      description:
        "Load a saved replay, verify its metadata against the adapter when present (schemaVersion " +
        `${REPLAY_SCHEMA_VERSION} checks adapter, protocolVersion, observationSchemaVersion and manifestHash; ` +
        "schemaVersion 1 replays are still accepted), reset the harness to its seed, replay its recorded " +
        "actions and compare every observation against the saved trace byte-for-byte. Returns matches, " +
        "schemaVersion, metadata and the first difference (tick, expected, actual) when it diverges; leaves " +
        "the run at the replayed state.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: {
            type: "string",
            pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
            description: "Replay name (letters, digits, dot, underscore, dash).",
          },
        },
        required: ["name"],
      },
    },
  ];
}

const TOOL_ARGUMENTS = {
  reset: ["seed"],
  observe: [],
  step: ["actions", "ticks", "trace"],
  run_until: ["condition", "policy", "options", "timeoutMs", "maxTicks", "trace"],
  list_scenarios: [],
  save_replay: ["name"],
  load_replay: ["name"],
};

function requireInteger(value, name, minimum, maximum) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`'${name}' must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function requireBoolean(value, name) {
  if (typeof value !== "boolean") {
    throw new Error(`'${name}' must be a boolean.`);
  }
  return value;
}

function requireReplayName(value) {
  if (typeof value !== "string" || !REPLAY_NAME_PATTERN.test(value)) {
    throw new Error("'name' must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ (no path separators).");
  }
  return value;
}

export function createAgentPlayServer(options) {
  const bridge = new AgentPlayBridge(options);
  const replaysDir = options.replaysDir
    ? resolve(options.replaysDir)
    : resolve(options.projectDir, ".agent-play", "replays");
  const writeOutput =
    typeof options.writeOutput === "function"
      ? options.writeOutput
      : (text) => {
          process.stdout.write(text);
        };
  let queue = Promise.resolve();
  let manifestPromise = null;

  function withBridge(task) {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function getManifest() {
    return withBridge(async () => {
      if (!manifestPromise) {
        manifestPromise = bridge
          .request("manifest", {}, 30000)
          .then((response) => validateManifest(response.manifest));
        manifestPromise.catch(() => {
          manifestPromise = null;
        });
      }
      return await manifestPromise;
    });
  }

  function replayPath(name) {
    const validated = requireReplayName(name);
    const base = resolve(replaysDir);
    const target = resolve(base, `${validated}.json`);
    if (!target.startsWith(base + sep)) {
      throw new Error("Replay path escapes the replay directory.");
    }
    return target;
  }

  const handlers = {
    async reset(args) {
      const seed = requireInteger(args.seed, "seed", 0, MAX_SAFE_SEED);
      const response = await bridge.request("reset", { seed }, 30000);
      return { seed: response.seed, tick: response.tick, observation: response.observation };
    },
    async observe() {
      const response = await bridge.request("observe", {}, 30000);
      return { seed: response.seed, tick: response.tick, observation: response.observation };
    },
    async step(args) {
      const { actions } = args;
      let ticks;
      if (Array.isArray(actions)) {
        if (actions.length < 1 || actions.length > MAX_STEP_TICKS) {
          throw new Error(`'actions' array must contain between 1 and ${MAX_STEP_TICKS} actions.`);
        }
        if (args.ticks !== undefined) {
          ticks = requireInteger(args.ticks, "ticks", 1, MAX_STEP_TICKS);
          if (actions.length > 1 && ticks !== actions.length) {
            throw new Error(
              "'ticks' must be omitted or equal the number of actions when 'actions' has several entries.",
            );
          }
        } else {
          ticks = actions.length;
        }
      } else if (isPlainObject(actions)) {
        ticks = args.ticks === undefined ? 1 : requireInteger(args.ticks, "ticks", 1, MAX_STEP_TICKS);
      } else {
        throw new Error("'actions' must be an action object or an array of action objects.");
      }
      const params = { actions, ticks };
      if (args.trace !== undefined) {
        params.trace = requireBoolean(args.trace, "trace");
      }
      const timeoutMs = Math.max(20000, Math.ceil((ticks / 60) * 1000) + 15000);
      const response = await bridge.request("step", params, timeoutMs);
      return {
        seed: response.seed,
        tick: response.tick,
        ticks: response.ticks,
        observation: response.observation,
        ...(response.observations ? { observations: response.observations } : {}),
      };
    },
    async run_until(args) {
      if (typeof args.condition !== "string" || args.condition.trim() === "") {
        throw new Error("'condition' must be a non-empty condition string, e.g. \"time >= 2 or state != Running\".");
      }
      const params = { condition: args.condition };
      if (args.policy !== undefined) {
        if (typeof args.policy !== "string" || args.policy.trim() === "") {
          throw new Error("'policy' must be a non-empty string.");
        }
        params.policy = args.policy;
      }
      if (args.options !== undefined) {
        if (!isPlainObject(args.options)) {
          throw new Error("'options' must be a JSON object.");
        }
        params.options = args.options;
      }
      const hasMaxTicks = args.maxTicks !== undefined;
      const hasTimeoutMs = args.timeoutMs !== undefined;
      let timeoutMs;
      if (hasTimeoutMs) {
        timeoutMs = requireInteger(
          args.timeoutMs,
          "timeoutMs",
          MIN_RUN_UNTIL_TIMEOUT_MS,
          MAX_RUN_UNTIL_TIMEOUT_MS,
        );
      } else if (!hasMaxTicks) {
        timeoutMs = DEFAULT_RUN_UNTIL_TIMEOUT_MS;
      }
      let maxTicks;
      if (hasMaxTicks) {
        maxTicks = requireInteger(args.maxTicks, "maxTicks", 1, MAX_RUN_UNTIL_TICKS);
      }
      if (timeoutMs !== undefined) {
        params.timeoutMs = timeoutMs;
      }
      if (maxTicks !== undefined) {
        params.maxTicks = maxTicks;
      }
      if (args.trace !== undefined) {
        params.trace = requireBoolean(args.trace, "trace");
      }
      const wallBudgetMs = timeoutMs ?? 0;
      const tickBudgetMs = maxTicks !== undefined ? Math.ceil((maxTicks / 60) * 1000) : 0;
      const response = await bridge.request(
        "run_until",
        params,
        Math.max(wallBudgetMs, tickBudgetMs) + 20000,
      );
      return {
        reached: response.reached,
        outcome: response.outcome,
        condition: response.condition,
        policy: response.policy,
        ticksRun: response.ticksRun,
        tick: response.tick,
        elapsedMs: response.elapsedMs,
        observation: response.observation,
        ...(response.observations ? { observations: response.observations } : {}),
      };
    },
    async list_scenarios() {
      const response = await bridge.request("scenarios", {}, 30000);
      return { scenarios: response.scenarios };
    },
    async save_replay(args) {
      const path = replayPath(args.name);
      const response = await bridge.request("replay", {}, 30000);
      if (typeof response.replay !== "string") {
        throw new Error("Agent play bridge returned no replay data.");
      }
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, response.replay, "utf8");
      return {
        name: args.name,
        path,
        schemaVersion: response.schemaVersion ?? REPLAY_SCHEMA_VERSION,
        seed: response.seed,
        ticks: response.ticks,
        observations: response.ticks + 1,
      };
    },
    async load_replay(args) {
      const path = replayPath(args.name);
      let text;
      try {
        text = readFileSync(path, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") {
          throw new Error(`Replay not found: ${path}`);
        }
        throw new Error(`Could not read replay ${path}: ${error.message}`);
      }
      let header;
      try {
        header = JSON.parse(text);
      } catch (error) {
        throw new Error(`Replay file is not valid JSON: ${error.message}`);
      }
      const ticks = Number.isInteger(header?.ticks) && header.ticks >= 0 ? header.ticks : 0;
      const safeTicks = Math.min(ticks, MAX_REPLAY_TICKS);
      const timeoutMs = Math.min(240000, Math.max(30000, Math.ceil((safeTicks / 60) * 1000) + 20000));
      const response = await bridge.request("replay_verify", { replay: text }, timeoutMs);
      return {
        name: args.name,
        path,
        schemaVersion: response.schemaVersion ?? null,
        metadata: response.metadata ?? null,
        matches: response.matches,
        seed: response.seed,
        ticks: response.ticks,
        observations: response.observations,
        firstDifference: response.firstDifference ?? null,
        observation: response.observation,
      };
    },
  };

  async function callTool(name, args) {
    return withBridge(async () => {
      const handler = Object.hasOwn(handlers, name) ? handlers[name] : null;
      if (!handler) {
        throw new Error(`Unknown tool: ${name}`);
      }
      if (!isPlainObject(args)) {
        throw new Error("Tool arguments must be a JSON object.");
      }
      const allowed = Object.hasOwn(TOOL_ARGUMENTS, name) ? TOOL_ARGUMENTS[name] : [];
      for (const key of Object.keys(args)) {
        if (!allowed.includes(key)) {
          throw new Error(`Unknown argument '${key}' for tool '${name}'.`);
        }
      }
      return await handler(args);
    });
  }

  async function handleToolsCall(params) {
    if (!isPlainObject(params) || typeof params.name !== "string" || params.name === "") {
      throw new RpcError(-32602, "tools/call requires a tool 'name'.");
    }
    const args = params.arguments ?? {};
    try {
      const result = await callTool(params.name, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      };
    }
  }

  async function dispatchRequest(method, params) {
    switch (method) {
      case "initialize": {
        const requested =
          isPlainObject(params) &&
          typeof params.protocolVersion === "string" &&
          params.protocolVersion.length > 0
            ? params.protocolVersion
            : DEFAULT_MCP_PROTOCOL_VERSION;
        return {
          protocolVersion: requested,
          capabilities: { tools: {}, experimental: { "godot-agent-play": buildCapabilities() } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions:
            "Headless deterministic agent play for a Godot game over MCP. Call initialize, then " +
            "tools/list for adapter-defined actions, metrics, policies and scenarios. Use reset(seed) to " +
            "start a run, step(actions) or run_until(condition, maxTicks?, timeoutMs?) to advance it, " +
            "observe to read the latest state, list_scenarios to discover deterministic checks, and " +
            "save_replay/load_replay for byte-for-byte deterministic replay verification. Observations " +
            "may expose pending modal choices in a choices array; answer them with a top-level choice " +
            "field (zero-based index or option id) in the action.",
        };
      }
      case "ping":
        return {};
      case "tools/list": {
        const manifest = await getManifest();
        return { tools: buildTools(manifest) };
      }
      case "tools/call":
        return await handleToolsCall(params);
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  function writeMessage(message) {
    writeOutput(`${JSON.stringify(message)}\n`);
  }

  async function handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${error.message}` },
      });
      return;
    }
    if (!isPlainObject(message) || typeof message.method !== "string") {
      const id = isPlainObject(message) && message.id !== undefined ? message.id : null;
      writeMessage({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    if (message.id === undefined) {
      // Notifications (notifications/initialized, notifications/cancelled, ...) need no response.
      return;
    }
    try {
      const result = await dispatchRequest(message.method, message.params ?? {});
      writeMessage({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      if (error instanceof RpcError) {
        writeMessage({ jsonrpc: "2.0", id: message.id, error: { code: error.code, message: error.message } });
      } else {
        writeMessage({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        });
      }
    }
  }

  async function shutdown() {
    try {
      await bridge.close();
    } catch {
      // Best effort cleanup.
    }
  }

  return { handleLine, shutdown, bridge };
}
