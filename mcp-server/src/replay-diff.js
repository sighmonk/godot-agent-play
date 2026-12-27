import { readFileSync } from "node:fs";
import { AgentPlayBridge } from "./bridge.js";
import { ReplayError, parseReplayText } from "./replay.js";
import { validateManifest } from "./server.js";

const MAX_DETAIL_LINES = 40;
const MAX_INPUT_TICKS_DETAILED = 10;
const MAX_VALUE_LENGTH = 120;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function escapePointerSegment(segment) {
  return String(segment).replace(/~/g, "~0").replace(/\//g, "~1");
}

function pointerChild(pointer, key) {
  return `${pointer}/${escapePointerSegment(key)}`;
}

function deepEqual(left, right) {
  if (left === right) {
    return true;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => deepEqual(value, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    if (leftKeys.length !== Object.keys(right).length) {
      return false;
    }
    return leftKeys.every((key) => hasOwn(right, key) && deepEqual(left[key], right[key]));
  }
  return false;
}

function schemaType(schemaNode) {
  if (typeof schemaNode.type === "string") {
    return schemaNode.type;
  }
  if (Array.isArray(schemaNode.type)) {
    return schemaNode.type.join("|");
  }
  if (isPlainObject(schemaNode.properties)) {
    return "object";
  }
  if (schemaNode.items !== undefined) {
    return "array";
  }
  return "";
}

function schemaChild(schemaNode, key) {
  if (!isPlainObject(schemaNode)) {
    return undefined;
  }
  if (isPlainObject(schemaNode.properties) && hasOwn(schemaNode.properties, key)) {
    return schemaNode.properties[key];
  }
  if (isPlainObject(schemaNode.additionalProperties)) {
    return schemaNode.additionalProperties;
  }
  return undefined;
}

function schemaItems(schemaNode) {
  if (isPlainObject(schemaNode) && isPlainObject(schemaNode.items)) {
    return schemaNode.items;
  }
  return undefined;
}

function schemaRequires(schemaNode, key) {
  return isPlainObject(schemaNode) && Array.isArray(schemaNode.required) && schemaNode.required.includes(key);
}

function annotate(schemaNode, { hasSchema, required = false }) {
  if (!hasSchema) {
    return "";
  }
  if (!isPlainObject(schemaNode)) {
    return " (not in observation schema)";
  }
  const parts = [];
  const type = schemaType(schemaNode);
  if (type !== "") {
    parts.push(type);
  }
  if (required) {
    parts.push("required");
  }
  let text = parts.join(", ");
  if (typeof schemaNode.description === "string" && schemaNode.description !== "") {
    text = text === "" ? schemaNode.description : `${text}: ${schemaNode.description}`;
  }
  if (text.length > MAX_VALUE_LENGTH) {
    text = `${text.slice(0, MAX_VALUE_LENGTH - 3)}...`;
  }
  return text === "" ? "" : ` (${text})`;
}

function orderedKeys(left, right, schemaNode) {
  const remaining = new Set([...Object.keys(left), ...Object.keys(right)]);
  const keys = [];
  if (isPlainObject(schemaNode) && isPlainObject(schemaNode.properties)) {
    for (const key of Object.keys(schemaNode.properties)) {
      if (remaining.delete(key)) {
        keys.push(key);
      }
    }
  }
  keys.push(...[...remaining].sort());
  return keys;
}

function collectDiffEntries(left, right, pointer, schemaNode, hasSchema, entries) {
  if (isPlainObject(left) && isPlainObject(right)) {
    for (const key of orderedKeys(left, right, hasSchema ? schemaNode : undefined)) {
      const childPointer = pointerChild(pointer, key);
      const inLeft = hasOwn(left, key);
      const inRight = hasOwn(right, key);
      const childSchema = hasSchema ? schemaChild(schemaNode, key) : undefined;
      if (inLeft && inRight) {
        collectDiffEntries(left[key], right[key], childPointer, childSchema, hasSchema, entries);
      } else if (inRight) {
        entries.push({
          kind: "added",
          pointer: childPointer,
          value: right[key],
          annotation: annotate(childSchema, { hasSchema }),
        });
      } else {
        entries.push({
          kind: "removed",
          pointer: childPointer,
          value: left[key],
          annotation: annotate(childSchema, { hasSchema, required: schemaRequires(schemaNode, key) }),
        });
      }
    }
    return;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    const itemsSchema = hasSchema ? schemaItems(schemaNode) : undefined;
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index++) {
      const childPointer = pointerChild(pointer, index);
      const inLeft = index < left.length;
      const inRight = index < right.length;
      if (inLeft && inRight) {
        collectDiffEntries(left[index], right[index], childPointer, itemsSchema, hasSchema, entries);
      } else if (inRight) {
        entries.push({
          kind: "added",
          pointer: childPointer,
          value: right[index],
          annotation: annotate(itemsSchema, { hasSchema }),
        });
      } else {
        entries.push({
          kind: "removed",
          pointer: childPointer,
          value: left[index],
          annotation: annotate(itemsSchema, { hasSchema }),
        });
      }
    }
    return;
  }
  if (deepEqual(left, right)) {
    return;
  }
  entries.push({
    kind: "changed",
    pointer,
    oldValue: left,
    newValue: right,
    annotation: annotate(hasSchema ? schemaNode : undefined, { hasSchema }),
  });
}

function formatValue(value) {
  let text = JSON.stringify(value);
  if (text === undefined) {
    text = String(value);
  }
  if (text.length > MAX_VALUE_LENGTH) {
    text = `${text.slice(0, MAX_VALUE_LENGTH - 3)}...`;
  }
  return text;
}

function formatDiffEntry(entry) {
  const marker = entry.kind === "changed" ? "~" : entry.kind === "added" ? "+" : "-";
  if (entry.kind === "changed") {
    return `  ${marker} ${entry.pointer}: ${formatValue(entry.oldValue)} -> ${formatValue(entry.newValue)}${entry.annotation}`;
  }
  return `  ${marker} ${entry.pointer}: ${formatValue(entry.value)}${entry.annotation}`;
}

function appendEntries(lines, entries) {
  const shown = entries.slice(0, MAX_DETAIL_LINES);
  for (const entry of shown) {
    lines.push(formatDiffEntry(entry));
  }
  const omitted = entries.length - shown.length;
  if (omitted > 0) {
    lines.push(`  ... and ${omitted} more differences`);
  }
}

export function diffReplays(left, right, options = {}) {
  const observationSchema = isPlainObject(options.observationSchema) ? options.observationSchema : null;
  const hasSchema = observationSchema !== null;

  const metadataEntries = [];
  if (left.metadata !== null || right.metadata !== null) {
    collectDiffEntries(left.metadata ?? {}, right.metadata ?? {}, "/metadata", null, false, metadataEntries);
  }
  const metadataChanged =
    (left.metadata === null) !== (right.metadata === null) || metadataEntries.length > 0;

  const differingInputTicks = [];
  const inputEntries = [];
  const inputCount = Math.max(left.inputs.length, right.inputs.length);
  for (let index = 0; index < inputCount; index++) {
    const inLeft = index < left.inputs.length;
    const inRight = index < right.inputs.length;
    const tickEntries = [];
    if (inLeft && inRight) {
      collectDiffEntries(left.inputs[index], right.inputs[index], `/inputs/${index}`, null, false, tickEntries);
    } else if (inRight) {
      tickEntries.push({ kind: "added", pointer: `/inputs/${index}`, value: right.inputs[index], annotation: "" });
    } else {
      tickEntries.push({ kind: "removed", pointer: `/inputs/${index}`, value: left.inputs[index], annotation: "" });
    }
    if (tickEntries.length > 0) {
      differingInputTicks.push(index);
      if (differingInputTicks.length <= MAX_INPUT_TICKS_DETAILED) {
        inputEntries.push(...tickEntries);
      }
    }
  }

  let firstObservationTick = null;
  let firstObservationMissing = null;
  const observationEntries = [];
  const observationCount = Math.max(left.observations.length, right.observations.length);
  for (let index = 0; index < observationCount; index++) {
    const inLeft = index < left.observations.length;
    const inRight = index < right.observations.length;
    if (inLeft && inRight && deepEqual(left.observations[index], right.observations[index])) {
      continue;
    }
    firstObservationTick = index;
    if (!inLeft) {
      firstObservationMissing = "a";
      observationEntries.push({
        kind: "added",
        pointer: `/observations/${index}`,
        value: right.observations[index],
        annotation: annotate(observationSchema, { hasSchema }),
      });
    } else if (!inRight) {
      firstObservationMissing = "b";
      observationEntries.push({
        kind: "removed",
        pointer: `/observations/${index}`,
        value: left.observations[index],
        annotation: annotate(observationSchema, { hasSchema }),
      });
    } else {
      collectDiffEntries(
        left.observations[index],
        right.observations[index],
        `/observations/${index}`,
        observationSchema,
        hasSchema,
        observationEntries,
      );
    }
    break;
  }

  const seedChanged = left.seed !== right.seed;
  const ticksChanged = left.ticks !== right.ticks;
  const inputsIdentical = differingInputTicks.length === 0 && left.inputs.length === right.inputs.length;
  const observationsIdentical =
    firstObservationTick === null && left.observations.length === right.observations.length;
  const identical =
    left.schemaVersion === right.schemaVersion &&
    !metadataChanged &&
    !seedChanged &&
    !ticksChanged &&
    inputsIdentical &&
    observationsIdentical;

  return {
    fileA: options.fileA ?? "A",
    fileB: options.fileB ?? "B",
    identical,
    schemaVersionA: left.schemaVersion,
    schemaVersionB: right.schemaVersion,
    metadataA: left.metadata,
    metadataB: right.metadata,
    metadataChanged,
    metadataEntries,
    seedA: left.seed,
    seedB: right.seed,
    seedChanged,
    ticksA: left.ticks,
    ticksB: right.ticks,
    ticksChanged,
    inputCountA: left.inputs.length,
    inputCountB: right.inputs.length,
    differingInputTicks,
    inputEntries,
    observationCountA: left.observations.length,
    observationCountB: right.observations.length,
    firstObservationTick,
    firstObservationMissing,
    observationEntries,
  };
}

function describeReplay(label, file, schemaVersion, metadata, ticks, observationCount) {
  const parts = [`schemaVersion ${schemaVersion}`];
  if (isPlainObject(metadata) && typeof metadata.adapter === "string") {
    parts.push(`adapter ${metadata.adapter}`);
  }
  parts.push(`${ticks} ticks`);
  parts.push(`${observationCount} observations`);
  return `Replay ${label}: ${file} (${parts.join(", ")})`;
}

export function formatReplayDiff(result) {
  const lines = [];
  lines.push(
    describeReplay(
      "A",
      result.fileA,
      result.schemaVersionA,
      result.metadataA,
      result.ticksA,
      result.observationCountA,
    ),
  );
  lines.push(
    describeReplay(
      "B",
      result.fileB,
      result.schemaVersionB,
      result.metadataB,
      result.ticksB,
      result.observationCountB,
    ),
  );
  if (result.schemaVersionA === result.schemaVersionB) {
    lines.push(`schemaVersion: same (${result.schemaVersionA})`);
  } else {
    lines.push(`schemaVersion: ${result.schemaVersionA} -> ${result.schemaVersionB}`);
  }
  if (!result.metadataChanged) {
    lines.push(result.metadataA === null ? "metadata: none (schemaVersion 1)" : "metadata: identical");
  } else {
    lines.push("metadata:");
    appendEntries(lines, result.metadataEntries);
  }
  lines.push(result.seedChanged ? `seed: ${result.seedA} -> ${result.seedB}` : `seed: same (${result.seedA})`);
  lines.push(result.ticksChanged ? `ticks: ${result.ticksA} -> ${result.ticksB}` : `ticks: same (${result.ticksA})`);
  if (result.inputCountA === result.inputCountB && result.differingInputTicks.length === 0) {
    lines.push(`inputs: identical (${result.inputCountA} ticks)`);
  } else if (result.differingInputTicks.length === 0) {
    lines.push(`inputs: length differs (A has ${result.inputCountA}, B has ${result.inputCountB})`);
  } else {
    const total = Math.max(result.inputCountA, result.inputCountB);
    const counts =
      result.inputCountA === result.inputCountB
        ? ""
        : ` (A has ${result.inputCountA}, B has ${result.inputCountB})`;
    lines.push(`inputs: ${result.differingInputTicks.length} of ${total} ticks differ${counts}`);
    appendEntries(lines, result.inputEntries);
    const omittedTicks = result.differingInputTicks.length - MAX_INPUT_TICKS_DETAILED;
    if (omittedTicks > 0) {
      lines.push(`  ... and ${omittedTicks} more differing input ticks`);
    }
  }
  if (result.firstObservationTick === null) {
    lines.push(`observations: identical (${result.observationCountA} observations)`);
  } else {
    let label = `observations: first difference at tick ${result.firstObservationTick}`;
    if (result.firstObservationMissing === "a") {
      label += " (missing in A)";
    } else if (result.firstObservationMissing === "b") {
      label += " (missing in B)";
    }
    lines.push(label);
    appendEntries(lines, result.observationEntries);
  }
  lines.push(`result: ${result.identical ? "identical" : "different"}`);
  return lines.join("\n");
}

export function parseObservationSchema(text, sourceLabel = "Observation schema") {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ReplayError(`${sourceLabel} is not valid JSON: ${error.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new ReplayError(`${sourceLabel} must be a JSON object.`);
  }
  if (isPlainObject(parsed.observationSchema)) {
    return parsed.observationSchema;
  }
  return parsed;
}

function readTextFile(path, label) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new ReplayError(`${label} not found: ${path}`);
    }
    throw new ReplayError(`Could not read ${label.toLowerCase()} ${path}: ${error.message}`);
  }
}

export function loadReplayFile(path) {
  const text = readTextFile(path, "Replay file");
  try {
    return parseReplayText(text);
  } catch (error) {
    if (error instanceof ReplayError) {
      throw new ReplayError(`${path}: ${error.message}`);
    }
    throw error;
  }
}

export function loadObservationSchemaFile(path) {
  const text = readTextFile(path, "Schema file");
  return parseObservationSchema(text, `Schema file ${path}`);
}

export async function fetchAdapterObservationSchema(options) {
  const bridge = new AgentPlayBridge({
    projectDir: options.projectDir,
    godotPath: options.godotPath,
    adapterPath: options.adapterPath,
    runtimePath: options.runtimePath,
    bridgeScene: options.bridgeScene,
    godotArgs: options.godotArgs ?? [],
  });
  try {
    const response = await bridge.request("manifest", {}, 30000);
    return validateManifest(response.manifest).observationSchema;
  } finally {
    await bridge.close();
  }
}

export async function runReplayDiffCommand(options, streams = {}) {
  const stdout = streams.stdout ?? process.stdout;
  const stderr = streams.stderr ?? process.stderr;
  try {
    const replayA = loadReplayFile(options.fileA);
    const replayB = loadReplayFile(options.fileB);
    let observationSchema = null;
    if (options.schemaPath) {
      observationSchema = loadObservationSchemaFile(options.schemaPath);
    } else if (options.adapterPath || options.bridgeScene) {
      observationSchema = await fetchAdapterObservationSchema(options);
    }
    const result = diffReplays(replayA, replayB, {
      observationSchema,
      fileA: options.fileA,
      fileB: options.fileB,
    });
    stdout.write(`${formatReplayDiff(result)}\n`);
    return result.identical ? 0 : 1;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}
