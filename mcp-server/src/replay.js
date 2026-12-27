import {
  MAX_REPLAY_TICKS,
  MAX_SAFE_SEED,
  OLDEST_REPLAY_SCHEMA_VERSION,
  REPLAY_SCHEMA_VERSION,
} from "./protocol.js";

export class ReplayError extends Error {}

const COMMON_FIELDS = ["schemaVersion", "seed", "ticks", "inputs", "observations"];
const REQUIRED_METADATA_FIELDS = ["adapter", "protocolVersion", "observationSchemaVersion", "manifestHash"];
const OPTIONAL_METADATA_FIELDS = ["godotVersion"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isInteger(value) {
  return typeof value === "number" && Number.isInteger(value);
}

export function validateReplayMetadata(metadata) {
  if (!isPlainObject(metadata)) {
    throw new ReplayError("Replay metadata is required and must be a JSON object.");
  }
  for (const key of Object.keys(metadata)) {
    if (!REQUIRED_METADATA_FIELDS.includes(key) && !OPTIONAL_METADATA_FIELDS.includes(key)) {
      throw new ReplayError(`Replay metadata has unknown field '${key}'.`);
    }
  }
  if (typeof metadata.adapter !== "string" || metadata.adapter.trim() === "") {
    throw new ReplayError("Replay metadata requires a non-empty string 'adapter'.");
  }
  if (!isInteger(metadata.protocolVersion) || metadata.protocolVersion < 1) {
    throw new ReplayError("Replay metadata requires a positive integer 'protocolVersion'.");
  }
  if (!isInteger(metadata.observationSchemaVersion) || metadata.observationSchemaVersion < 1) {
    throw new ReplayError("Replay metadata requires a positive integer 'observationSchemaVersion'.");
  }
  if (typeof metadata.manifestHash !== "string" || metadata.manifestHash.trim() === "") {
    throw new ReplayError("Replay metadata requires a non-empty string 'manifestHash'.");
  }
  const normalized = {
    adapter: metadata.adapter,
    protocolVersion: metadata.protocolVersion,
    observationSchemaVersion: metadata.observationSchemaVersion,
    manifestHash: metadata.manifestHash,
  };
  if (Object.prototype.hasOwnProperty.call(metadata, "godotVersion")) {
    if (typeof metadata.godotVersion !== "string" || metadata.godotVersion.trim() === "") {
      throw new ReplayError("Replay metadata 'godotVersion' must be a non-empty string.");
    }
    normalized.godotVersion = metadata.godotVersion;
  }
  return normalized;
}

export function parseReplayText(text) {
  if (typeof text !== "string" || text.trim() === "") {
    throw new ReplayError("Replay is empty.");
  }
  let root;
  try {
    root = JSON.parse(text);
  } catch (error) {
    throw new ReplayError(`Replay is not valid JSON: ${error.message}`);
  }
  if (!isPlainObject(root)) {
    throw new ReplayError("Replay must be a JSON object.");
  }
  if (!isInteger(root.schemaVersion)) {
    throw new ReplayError("Replay requires an integer 'schemaVersion'.");
  }
  const schemaVersion = root.schemaVersion;
  if (schemaVersion !== OLDEST_REPLAY_SCHEMA_VERSION && schemaVersion !== REPLAY_SCHEMA_VERSION) {
    throw new ReplayError(
      `Unsupported replay schemaVersion ${schemaVersion}; expected ${OLDEST_REPLAY_SCHEMA_VERSION} or ${REPLAY_SCHEMA_VERSION}.`,
    );
  }
  const allowedFields =
    schemaVersion === REPLAY_SCHEMA_VERSION ? [...COMMON_FIELDS, "metadata"] : COMMON_FIELDS;
  for (const key of Object.keys(root)) {
    if (!allowedFields.includes(key)) {
      throw new ReplayError(`Replay has unknown field '${key}'.`);
    }
  }
  let metadata = null;
  if (schemaVersion === REPLAY_SCHEMA_VERSION) {
    if (!Object.prototype.hasOwnProperty.call(root, "metadata")) {
      throw new ReplayError(`Replay schemaVersion ${REPLAY_SCHEMA_VERSION} requires a 'metadata' object.`);
    }
    metadata = validateReplayMetadata(root.metadata);
  }
  if (!isInteger(root.seed) || root.seed < 0 || root.seed > MAX_SAFE_SEED) {
    throw new ReplayError("Replay requires a non-negative integer 'seed'.");
  }
  if (!Array.isArray(root.inputs)) {
    throw new ReplayError("Replay requires a 'inputs' array.");
  }
  if (!Array.isArray(root.observations)) {
    throw new ReplayError("Replay requires a 'observations' array.");
  }
  const inputCount = root.inputs.length;
  const observationCount = root.observations.length;
  if (inputCount > MAX_REPLAY_TICKS) {
    throw new ReplayError(`Replay has ${inputCount} inputs; at most ${MAX_REPLAY_TICKS} are supported.`);
  }
  if (observationCount !== inputCount + 1) {
    throw new ReplayError(
      `Replay has ${inputCount} inputs and ${observationCount} observations; expected ${inputCount + 1} observations.`,
    );
  }
  if (!isInteger(root.ticks)) {
    throw new ReplayError("Replay requires an integer 'ticks'.");
  }
  if (root.ticks !== inputCount) {
    throw new ReplayError("Replay 'ticks' must equal the number of inputs.");
  }
  for (const input of root.inputs) {
    if (!isPlainObject(input)) {
      throw new ReplayError("Replay inputs must be JSON objects.");
    }
  }
  for (const observation of root.observations) {
    if (!isPlainObject(observation)) {
      throw new ReplayError("Replay observations must be JSON objects.");
    }
  }
  return {
    schemaVersion,
    metadata,
    seed: root.seed,
    ticks: root.ticks,
    inputs: root.inputs,
    observations: root.observations,
  };
}
