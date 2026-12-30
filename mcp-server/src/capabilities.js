import {
  OLDEST_REPLAY_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  REPLAY_SCHEMA_VERSION,
  RUNTIME_FEATURES,
  RUNTIME_KIND,
  SERVER_NAME,
  SERVER_VERSION,
} from "./protocol.js";

export function featureIds(features = RUNTIME_FEATURES) {
  return features.map((feature) => (typeof feature === "string" ? feature : feature.id));
}

export function buildCapabilities({
  runtime = RUNTIME_KIND,
  features = featureIds(),
  version = SERVER_VERSION,
} = {}) {
  return {
    name: SERVER_NAME,
    version,
    protocolVersion: PROTOCOL_VERSION,
    replaySchemaVersion: REPLAY_SCHEMA_VERSION,
    oldestReplaySchemaVersion: OLDEST_REPLAY_SCHEMA_VERSION,
    runtime,
    features: Array.from(features),
  };
}

export function getCapabilities(options) {
  return buildCapabilities(options);
}

export function formatCapabilitiesInstructions(capabilities) {
  return [
    `${capabilities.name} ${capabilities.version}`,
    `Protocol: ${capabilities.protocolVersion}`,
    `Replay schema: ${capabilities.replaySchemaVersion} (reads ${capabilities.oldestReplaySchemaVersion})`,
    `Runtime: ${capabilities.runtime}`,
    `Features (${capabilities.features.length}): ${capabilities.features.join(", ")}`,
    "",
  ].join("\n");
}

export function formatCapabilities(capabilities) {
  return `${JSON.stringify(capabilities, null, 2)}\n`;
}
