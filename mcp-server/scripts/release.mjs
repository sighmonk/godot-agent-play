#!/usr/bin/env node
// Release helper for godot-agent-play: validates version metadata, builds the source zip, writes
// release notes and smoke-tests the artifact on a temporary Godot project. Uses Node built-ins only.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  ADDON_MANIFEST_FILE,
  inspectAddonDirectory,
  REQUIRED_ADDON_FILES,
} from "../src/addon.js";
import { resolveGodotPath } from "../src/cli.js";

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const TAG_PATTERN =
  /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;

const ARCHIVE_INCLUDE = [
  "package.json",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "addons/agent_play",
  "mcp-server",
  "Fixture",
  "docs",
];

const REQUIRED_ARCHIVE_FILES = [
  "package.json",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "addons/agent_play/agent_play_bridge.gd",
  "addons/agent_play/agent_play_bridge_main.gd",
  "addons/agent_play/agent_play_harness.gd",
  "addons/agent_play/agent_play_protocol.gd",
  "addons/agent_play/agent_play_runner_main.gd",
  "addons/agent_play/README.md",
  "addons/agent_play/LICENSE",
  "addons/agent_play/icon.svg",
  "mcp-server/bin/godot-agent-play.js",
  "mcp-server/src/addon.js",
  "mcp-server/src/bridge.js",
  "mcp-server/src/cli.js",
  "mcp-server/src/clients.js",
  "mcp-server/src/doctor.js",
  "mcp-server/src/ignore.js",
  "mcp-server/src/init.js",
  "mcp-server/src/protocol.js",
  "mcp-server/src/replay-diff.js",
  "mcp-server/src/replay.js",
  "mcp-server/src/scaffold.js",
  "mcp-server/src/server.js",
  "mcp-server/src/verify.js",
  "Fixture/FixtureAdapter.gd",
  "docs/development.md",
  "docs/protocol.md",
];

const EXCLUDED_SEGMENTS = new Set([
  ".git",
  ".godot",
  ".agent-play",
  ".mcp",
  ".vscode",
  ".idea",
  ".vs",
  "node_modules",
]);
const EXCLUDED_BASENAMES = new Set([".DS_Store", "Thumbs.db", ".mcp.json"]);
const FORBIDDEN_ARCHIVE_SEGMENTS = new Set([
  ".git",
  ".godot",
  ".agent-play",
  ".mcp",
  ".vscode",
  "node_modules",
  "dist",
]);
const FORBIDDEN_ARCHIVE_BASENAMES = new Set([
  ".DS_Store",
  "Thumbs.db",
  ".mcp.json",
  ".env",
  "Directory.Build.props",
  "project.godot",
]);
const ASSET_STORE_PREFIX = "addons/agent_play/";
const ASSET_STORE_REQUIRED_FILES = [
  ...REQUIRED_ADDON_FILES,
  "README.md",
  "LICENSE",
  "icon.svg",
];
const ASSET_STORE_EXCLUDED_BASENAMES = new Set([".DS_Store", "Thumbs.db", ADDON_MANIFEST_FILE]);

const ZIP_DOS_DATE = (1 << 5) | 1; // 1980-01-01, fixed for reproducible archives.
const ZIP_DOS_TIME = 0;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export class ReleaseError extends Error {}

export function parseReleaseTag(tag) {
  if (typeof tag !== "string" || tag.length === 0 || tag.trim() !== tag) {
    throw new ReleaseError("Release tag must be a non-empty string without surrounding whitespace.");
  }
  const match = TAG_PATTERN.exec(tag);
  if (!match) {
    throw new ReleaseError(
      `Release tag must look like vMAJOR.MINOR.PATCH (optionally -prerelease): ${tag}`,
    );
  }
  const version = match[1];
  return { tag, version, prerelease: version.includes("-") };
}

export function readPackageJson(rootDir = PACKAGE_ROOT) {
  const packagePath = join(rootDir, "package.json");
  try {
    return JSON.parse(readFileSync(packagePath, "utf8"));
  } catch (error) {
    throw new ReleaseError(`Could not read ${packagePath}: ${error.message}`);
  }
}

export function readPackageVersion(rootDir = PACKAGE_ROOT) {
  const pkg = readPackageJson(rootDir);
  if (typeof pkg.version !== "string" || !SEMVER_PATTERN.test(pkg.version)) {
    throw new ReleaseError(`package.json version is not valid SemVer: ${String(pkg.version)}`);
  }
  return pkg.version;
}

const REQUIRED_PACKAGE_FILES = [
  "addons/agent_play",
  "mcp-server/bin",
  "mcp-server/src",
  "docs/*.md",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
];
const FORBIDDEN_PACKAGE_FILES = [
  "Fixture",
  "mcp-server/test",
  "mcp-server/scripts",
  "mcp-server/examples",
  ".godot",
  "docs/media",
  "dist",
  "node_modules",
];

export function validatePackageMetadata(pkg, { rootDir = PACKAGE_ROOT } = {}) {
  const issues = [];
  if (pkg.name !== "godot-agent-play") {
    issues.push(`name must be "godot-agent-play" (got ${JSON.stringify(pkg.name)})`);
  }
  if (pkg.type !== "module") {
    issues.push(`type must be "module" (got ${JSON.stringify(pkg.type)})`);
  }
  if (pkg.license !== "MIT") {
    issues.push(`license must be "MIT" (got ${JSON.stringify(pkg.license)})`);
  }
  if (pkg.repository?.url !== "git+https://github.com/sighmonk/godot-agent-play.git") {
    issues.push("repository.url must be git+https://github.com/sighmonk/godot-agent-play.git");
  }
  if (!/^https:\/\//.test(String(pkg.homepage ?? ""))) {
    issues.push("homepage must be an https URL");
  }
  if (!/^https:\/\//.test(String(pkg.bugs?.url ?? ""))) {
    issues.push("bugs.url must be an https URL");
  }
  if (pkg.engines?.node !== ">=22") {
    issues.push(`engines.node must be ">=22" (got ${JSON.stringify(pkg.engines?.node)})`);
  }
  if (
    !Array.isArray(pkg.keywords) ||
    pkg.keywords.length === 0 ||
    pkg.keywords.some((keyword) => typeof keyword !== "string" || keyword.trim() === "")
  ) {
    issues.push("keywords must be a non-empty array of strings");
  }
  if (pkg.publishConfig?.access !== "public") {
    issues.push(
      `publishConfig.access must be "public" (got ${JSON.stringify(pkg.publishConfig?.access)})`,
    );
  }
  const binPath = pkg.bin?.["godot-agent-play"];
  if (binPath !== "mcp-server/bin/godot-agent-play.js") {
    issues.push(`bin["godot-agent-play"] must be "mcp-server/bin/godot-agent-play.js"`);
  }
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  if (!Array.isArray(pkg.files)) {
    issues.push("files must be an array");
  }
  for (const required of REQUIRED_PACKAGE_FILES) {
    if (!files.includes(required)) {
      issues.push(`files must include ${required}`);
    }
  }
  for (const entry of files) {
    const normalized = String(entry).replace(/^\.\//, "");
    const forbidden = FORBIDDEN_PACKAGE_FILES.some(
      (part) => normalized === part || normalized.startsWith(`${part}/`),
    );
    if (forbidden) {
      issues.push(`files must not include ${entry}`);
    }
  }
  for (const requiredFile of ["README.md", "LICENSE", ...(binPath ? [binPath] : [])]) {
    const filePath = join(rootDir, requiredFile);
    if (!existsSync(filePath) || !statSync(filePath).isFile() || statSync(filePath).size === 0) {
      issues.push(`${requiredFile} is missing or empty`);
    }
  }
  if (issues.length > 0) {
    throw new ReleaseError(`package.json is not publish-ready: ${issues.join("; ")}.`);
  }
  return pkg;
}

export function readServerVersion(rootDir = PACKAGE_ROOT) {
  const protocolPath = join(rootDir, "mcp-server", "src", "protocol.js");
  let text;
  try {
    text = readFileSync(protocolPath, "utf8");
  } catch (error) {
    throw new ReleaseError(`Could not read ${protocolPath}: ${error.message}`);
  }
  const match = /export const SERVER_VERSION = "([^"]+)";/.exec(text);
  if (!match) {
    throw new ReleaseError(`Could not find SERVER_VERSION in ${protocolPath}.`);
  }
  return match[1];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractChangelogSection(changelog, version) {
  const lines = String(changelog).split(/\r?\n/);
  const heading = new RegExp(`^## \\[?v?${escapeRegExp(version)}\\]?(?:\\s+-\\s+.*)?\\s*$`);
  let start = -1;
  for (let index = 0; index < lines.length; index++) {
    if (heading.test(lines[index])) {
      start = index + 1;
      break;
    }
  }
  if (start < 0) {
    return null;
  }
  let end = lines.length;
  for (let index = start; index < lines.length; index++) {
    if (/^##\s/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n").trim();
}

export function validateRelease({ tag, packageVersion, serverVersion, changelog }) {
  const parsed = parseReleaseTag(tag);
  if (!SEMVER_PATTERN.test(packageVersion)) {
    throw new ReleaseError(`package.json version is not valid SemVer: ${packageVersion}`);
  }
  if (serverVersion !== packageVersion) {
    throw new ReleaseError(
      `mcp-server/src/protocol.js SERVER_VERSION (${serverVersion}) does not match ` +
        `package.json (${packageVersion}).`,
    );
  }
  if (parsed.version !== packageVersion) {
    throw new ReleaseError(
      `Tag ${tag} does not match package.json version ${packageVersion}; expected v${packageVersion}.`,
    );
  }
  const changelogSection = extractChangelogSection(changelog, packageVersion);
  if (changelogSection === null || changelogSection === "") {
    throw new ReleaseError(
      `CHANGELOG.md has no "## [${packageVersion}]" section with release notes.`,
    );
  }
  return { ...parsed, changelogSection };
}

export function checkRelease({ tag, rootDir = PACKAGE_ROOT } = {}) {
  const packageVersion = readPackageVersion(rootDir);
  validatePackageMetadata(readPackageJson(rootDir), { rootDir });
  const serverVersion = readServerVersion(rootDir);
  const changelogPath = join(rootDir, "CHANGELOG.md");
  let changelog;
  try {
    changelog = readFileSync(changelogPath, "utf8");
  } catch (error) {
    throw new ReleaseError(`Could not read ${changelogPath}: ${error.message}`);
  }
  return validateRelease({
    tag: tag ?? `v${packageVersion}`,
    packageVersion,
    serverVersion,
    changelog,
  });
}

function isExcludedPath(relPath) {
  if (relPath === "docs/media" || relPath.startsWith("docs/media/")) {
    return true;
  }
  const parts = relPath.split("/");
  if (parts.some((part) => EXCLUDED_SEGMENTS.has(part))) {
    return true;
  }
  const base = parts[parts.length - 1];
  if (EXCLUDED_BASENAMES.has(base) || base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  return /\.(log|tmp|swp|swo)$/i.test(base) || base.endsWith("~");
}

export function collectArchiveFiles(rootDir = PACKAGE_ROOT) {
  const files = [];
  const addPath = (absPath, relPath) => {
    const stats = statSync(absPath);
    if (stats.isDirectory()) {
      const entries = readdirSync(absPath, { withFileTypes: true }).sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      );
      for (const entry of entries) {
        const childRel = relPath ? `${relPath}/${entry.name}` : entry.name;
        if (isExcludedPath(childRel)) {
          continue;
        }
        const childAbs = join(absPath, entry.name);
        if (entry.isDirectory()) {
          addPath(childAbs, childRel);
        } else if (entry.isFile()) {
          files.push({ path: childRel, absPath: childAbs });
        }
      }
      return;
    }
    if (stats.isFile() && !isExcludedPath(relPath)) {
      files.push({ path: relPath, absPath });
    }
  };
  for (const item of ARCHIVE_INCLUDE) {
    const absPath = join(rootDir, ...item.split("/"));
    if (!existsSync(absPath)) {
      throw new ReleaseError(`Missing release input: ${item}`);
    }
    addPath(absPath, item);
  }
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return files;
}

export function crc32(buffer) {
  let checksum = 0xffffffff;
  for (let index = 0; index < buffer.length; index++) {
    checksum = CRC_TABLE[(checksum ^ buffer[index]) & 0xff] ^ (checksum >>> 8);
  }
  return (checksum ^ 0xffffffff) >>> 0;
}

export function createZip(entries) {
  const sorted = [...entries].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const seen = new Set();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of sorted) {
    if (seen.has(entry.name)) {
      throw new ReleaseError(`Duplicate archive entry: ${entry.name}`);
    }
    seen.add(entry.name);
    const nameBytes = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressed = deflateRawSync(data, { level: 9 });
    const checksum = crc32(data);
    if (
      data.length > 0xffffffff ||
      compressed.length > 0xffffffff ||
      offset > 0xffffffff ||
      nameBytes.length > 0xffff
    ) {
      throw new ReleaseError(`Archive entry exceeds ZIP limits: ${entry.name}`);
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(ZIP_DOS_TIME, 10);
    local.writeUInt16LE(ZIP_DOS_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(ZIP_DOS_TIME, 12);
    central.writeUInt16LE(ZIP_DOS_DATE, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + compressed.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  if (offset > 0xffffffff || centralSize > 0xffffffff || sorted.length > 0xffff) {
    throw new ReleaseError("Release archive exceeds ZIP limits.");
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function validateArchiveEntryName(name) {
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0")) {
    throw new ReleaseError(`Unsafe archive entry name: ${name}`);
  }
  const parts = name.split("/");
  if (
    parts.some(
      (part) =>
        part === "" || part === "." || part === ".." || part.includes(":") || part.includes("\0"),
    )
  ) {
    throw new ReleaseError(`Unsafe archive entry name: ${name}`);
  }
}

export function readZip(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new ReleaseError("Archive is not a valid ZIP file.");
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
  for (let index = buffer.length - 22; index >= minOffset; index--) {
    if (
      buffer.readUInt32LE(index) === 0x06054b50 &&
      index + 22 + buffer.readUInt16LE(index + 20) === buffer.length
    ) {
      eocdOffset = index;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new ReleaseError("Archive is not a valid ZIP file (missing end of central directory).");
  }
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (centralOffset + centralSize > buffer.length) {
    throw new ReleaseError("Archive central directory is out of range.");
  }
  const entries = [];
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new ReleaseError("Archive central directory entry is invalid.");
    }
    const method = buffer.readUInt16LE(offset + 10);
    const checksum = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > buffer.length) {
      throw new ReleaseError("Archive central directory entry is truncated.");
    }
    const name = buffer.subarray(nameStart, nameEnd).toString("utf8");
    validateArchiveEntryName(name);
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new ReleaseError(`Archive local header is invalid for ${name}.`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new ReleaseError(`Archive data is truncated for ${name}.`);
    }
    const compressed = buffer.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compressed);
      } catch (error) {
        throw new ReleaseError(`Archive entry ${name} could not be decompressed: ${error.message}`);
      }
    } else {
      throw new ReleaseError(`Unsupported ZIP compression method ${method} for ${name}.`);
    }
    if (data.length !== uncompressedSize) {
      throw new ReleaseError(`Archive entry ${name} has an unexpected size.`);
    }
    if (crc32(data) !== checksum) {
      throw new ReleaseError(`Archive entry ${name} failed the CRC check.`);
    }
    entries.push({ name, data });
    offset = nameEnd + extraLength + commentLength;
  }
  return entries;
}

export function extractZip(buffer, destDir) {
  const entries = readZip(buffer);
  const root = resolve(destDir);
  mkdirSync(root, { recursive: true });
  const written = [];
  for (const entry of entries) {
    const target = resolve(root, ...entry.name.split("/"));
    const rel = relative(root, target);
    if (rel === "" || rel.startsWith("..") || resolve(root, rel) !== target) {
      throw new ReleaseError(`Archive entry escapes the extraction directory: ${entry.name}`);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entry.data);
    written.push(entry.name);
  }
  return written;
}

export function buildReleaseZip({ tag, rootDir = PACKAGE_ROOT } = {}) {
  const info = checkRelease({ tag: tag || undefined, rootDir });
  const rootPrefix = `godot-agent-play-${info.tag}`;
  const files = collectArchiveFiles(rootDir);
  const entries = files.map((file) => ({
    name: `${rootPrefix}/${file.path}`,
    data: readFileSync(file.absPath),
  }));
  return { info, rootPrefix, entries, zip: createZip(entries) };
}

export function packageRelease({ tag, outDir, rootDir = PACKAGE_ROOT } = {}) {
  const { info, entries, zip } = buildReleaseZip({ tag, rootDir });
  const archiveName = `godot-agent-play-${info.tag}.zip`;
  const resolvedOut = resolve(outDir ?? "dist");
  mkdirSync(resolvedOut, { recursive: true });
  const archivePath = join(resolvedOut, archiveName);
  writeFileSync(archivePath, zip);
  return {
    tag: info.tag,
    version: info.version,
    prerelease: info.prerelease,
    archiveName,
    archivePath,
    files: entries.map((entry) => entry.name),
    bytes: zip.length,
  };
}

function isAssetStoreExcluded(name) {
  return (
    ASSET_STORE_EXCLUDED_BASENAMES.has(name) ||
    name.endsWith(".import") ||
    name === ".env" ||
    name.startsWith(".env.") ||
    /\.(log|tmp|swp|swo)$/i.test(name) ||
    name.endsWith("~")
  );
}

export function collectAssetStoreFiles(rootDir = PACKAGE_ROOT) {
  const addonRoot = join(rootDir, "addons", "agent_play");
  if (!existsSync(addonRoot) || !statSync(addonRoot).isDirectory()) {
    throw new ReleaseError("Missing addon directory: addons/agent_play");
  }
  const files = [];
  const walk = (dir, prefix) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (EXCLUDED_SEGMENTS.has(entry.name) || entry.name === "dist") {
          continue;
        }
        walk(join(dir, entry.name), rel);
      } else if (entry.isFile() && !isAssetStoreExcluded(entry.name)) {
        files.push({ path: rel, absPath: join(dir, entry.name) });
      }
    }
  };
  walk(addonRoot, "");
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return files;
}

export function buildAssetStoreZip({ tag, rootDir = PACKAGE_ROOT } = {}) {
  const info = checkRelease({ tag: tag || undefined, rootDir });
  const files = collectAssetStoreFiles(rootDir);
  const present = new Set(files.map((file) => file.path));
  const missing = ASSET_STORE_REQUIRED_FILES.filter((name) => !present.has(name));
  if (missing.length > 0) {
    throw new ReleaseError(
      `Asset Store archive is missing required addon files: ${missing.join(", ")}.`,
    );
  }
  const licensePath = join(rootDir, "LICENSE");
  if (!existsSync(licensePath)) {
    throw new ReleaseError("Missing repository LICENSE file.");
  }
  const addonLicense = files.find((file) => file.path === "LICENSE");
  if (!readFileSync(addonLicense.absPath).equals(readFileSync(licensePath))) {
    throw new ReleaseError("addons/agent_play/LICENSE must match the repository LICENSE.");
  }
  const entries = files.map((file) => ({
    name: `${ASSET_STORE_PREFIX}${file.path}`,
    data: readFileSync(file.absPath),
  }));
  return { info, entries, zip: createZip(entries) };
}

export function packageAssetStore({ tag, outDir, rootDir = PACKAGE_ROOT } = {}) {
  const { info, entries, zip } = buildAssetStoreZip({ tag, rootDir });
  const archiveName = `godot-agent-play-${info.tag}-asset-store.zip`;
  const resolvedOut = resolve(outDir ?? "dist");
  mkdirSync(resolvedOut, { recursive: true });
  const archivePath = join(resolvedOut, archiveName);
  writeFileSync(archivePath, zip);
  return {
    tag: info.tag,
    version: info.version,
    prerelease: info.prerelease,
    archiveName,
    archivePath,
    files: entries.map((entry) => entry.name),
    bytes: zip.length,
  };
}

function validateAssetStoreEntry(relPath) {
  const parts = relPath.split("/");
  const base = parts[parts.length - 1];
  if (
    relPath === "" ||
    relPath.startsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("\0") ||
    parts.some(
      (part) =>
        part === "" ||
        part === "." ||
        part === ".." ||
        part.includes(":") ||
        EXCLUDED_SEGMENTS.has(part),
    ) ||
    FORBIDDEN_ARCHIVE_BASENAMES.has(base) ||
    isAssetStoreExcluded(base)
  ) {
    throw new ReleaseError(`Asset Store archive contains an excluded file: ${relPath}`);
  }
}

export function validateAssetStoreLayout({ zipBuffer, tag, rootDir = PACKAGE_ROOT } = {}) {
  const info = checkRelease({ tag: tag || undefined, rootDir });
  const entries = readZip(zipBuffer);
  const seen = new Set();
  for (const entry of entries) {
    if (!entry.name.startsWith(ASSET_STORE_PREFIX)) {
      throw new ReleaseError(
        `Asset Store archive entry is outside ${ASSET_STORE_PREFIX}: ${entry.name}`,
      );
    }
    const relPath = entry.name.slice(ASSET_STORE_PREFIX.length);
    validateAssetStoreEntry(relPath);
    if (seen.has(relPath)) {
      throw new ReleaseError(`Duplicate Asset Store archive entry: ${entry.name}`);
    }
    seen.add(relPath);
  }
  const actualFiles = [...seen].sort();
  const expectedFiles = collectAssetStoreFiles(rootDir)
    .map((file) => file.path)
    .sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    const actualSet = new Set(actualFiles);
    const expectedSet = new Set(expectedFiles);
    const missing = expectedFiles.filter((item) => !actualSet.has(item));
    const extra = actualFiles.filter((item) => !expectedSet.has(item));
    throw new ReleaseError(
      "Asset Store archive layout does not match addons/agent_play " +
        `(missing: ${missing.slice(0, 5).join(", ") || "none"}; ` +
        `unexpected: ${extra.slice(0, 5).join(", ") || "none"}).`,
    );
  }
  for (const required of ASSET_STORE_REQUIRED_FILES) {
    if (!seen.has(required)) {
      throw new ReleaseError(`Asset Store archive is missing required file: ${required}`);
    }
  }
  const licenseEntry = entries.find((entry) => entry.name === `${ASSET_STORE_PREFIX}LICENSE`);
  if (
    !licenseEntry ||
    !licenseEntry.data.equals(readFileSync(join(rootDir, "LICENSE")))
  ) {
    throw new ReleaseError("Asset Store archive LICENSE does not match the repository LICENSE.");
  }
  return { tag: info.tag, version: info.version, files: entries.map((entry) => entry.name) };
}

export function smokeTestAssetStore({ tag, artifactPath, godotPath, rootDir = PACKAGE_ROOT } = {}) {
  const info = checkRelease({ tag: tag || undefined, rootDir });
  const tempRoot = mkdtempSync(join(tmpdir(), "gap-asset-store-smoke-"));
  try {
    let resolvedArtifact = "";
    if (artifactPath) {
      resolvedArtifact = resolve(artifactPath);
      if (!existsSync(resolvedArtifact)) {
        throw new ReleaseError(`Asset Store archive not found: ${resolvedArtifact}`);
      }
    } else {
      resolvedArtifact = packageAssetStore({
        tag: info.tag,
        outDir: join(tempRoot, "dist"),
        rootDir,
      }).archivePath;
    }
    const zipBuffer = readFileSync(resolvedArtifact);
    const layout = validateAssetStoreLayout({ zipBuffer, tag: info.tag, rootDir });
    const extractDir = join(tempRoot, "extracted");
    extractZip(zipBuffer, extractDir);
    const projectDir = join(tempRoot, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "project.godot"),
      'config_version=5\n\n[application]\n\nconfig/name="AgentPlayStoreSmoke"\n',
    );
    cpSync(join(extractDir, "addons"), join(projectDir, "addons"), { recursive: true });
    mkdirSync(join(projectDir, "Fixture"), { recursive: true });
    cpSync(
      join(rootDir, "Fixture", "FixtureAdapter.gd"),
      join(projectDir, "Fixture", "FixtureAdapter.gd"),
    );
    const godot = godotPath || resolveGodotPath();
    const result = spawnSync(
      godot,
      [
        "--headless",
        "--path",
        projectDir,
        "--script",
        "res://addons/agent_play/agent_play_runner_main.gd",
        "--",
        "--adapter=res://Fixture/FixtureAdapter.gd",
        "--scenario=first-kill",
      ],
      { encoding: "utf8", timeout: 120000, windowsHide: true },
    );
    if (result.error) {
      throw new ReleaseError(
        `Could not launch Godot (${godot}) for the Asset Store smoke test: ${result.error.message}`,
      );
    }
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const doneLine = output.split(/\r?\n/).find((line) => line.startsWith("DONE ")) ?? "";
    if (result.status !== 0 || doneLine === "" || !doneLine.includes("reached=true")) {
      throw new ReleaseError(
        `Asset Store smoke test failed in Godot (exit ${result.status}):\n${output.trim()}`,
      );
    }
    return {
      tag: layout.tag,
      version: layout.version,
      archivePath: resolvedArtifact,
      files: layout.files.length,
      scenario: "first-kill",
      done: doneLine,
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function buildReleaseNotes({ tag, rootDir = PACKAGE_ROOT } = {}) {
  const info = checkRelease({ tag: tag || undefined, rootDir });
  const zipName = `godot-agent-play-${info.tag}.zip`;
  const npmName = `godot-agent-play-${info.version}.tgz`;
  const storeName = `godot-agent-play-${info.tag}-asset-store.zip`;
  return [
    info.changelogSection,
    "",
    "## Release artifacts",
    "",
    `- \`${zipName}\` — source archive with \`addons/agent_play/\`, \`mcp-server/\`, \`Fixture/\`, \`docs/\` (Markdown), \`package.json\`, \`README.md\`, \`CHANGELOG.md\` and \`LICENSE\`.`,
    `- \`${npmName}\` — npm package tarball (also published as \`godot-agent-play@${info.version}\` on npm; \`npm install -g ./${npmName}\` installs it without the registry).`,
    `- \`${storeName}\` — addon-only archive (\`addons/agent_play/\` with \`README.md\`, \`LICENSE\` and \`icon.svg\`) for the Godot Asset Store.`,
    "- `SHA256SUMS.txt` — SHA-256 checksums for the archives.",
    "",
    "## Pin this release",
    "",
    "Run the published npm package without a global install:",
    "",
    "```powershell",
    `npx -y godot-agent-play@${info.version} --version`,
    `npx -y godot-agent-play@${info.version} install-addon C:\\path\\to\\your\\game`,
    "```",
    "",
    "Or download the zip, unzip it to a stable folder and point your MCP client at",
    "`<unzipped>/mcp-server/bin/godot-agent-play.js`:",
    "",
    "```powershell",
    `node C:\\tools\\godot-agent-play-${info.tag}\\mcp-server\\bin\\godot-agent-play.js --version`,
    `node C:\\tools\\godot-agent-play-${info.tag}\\mcp-server\\bin\\godot-agent-play.js install-addon C:\\path\\to\\your\\game`,
    "```",
    "",
    `See [docs/development.md](https://github.com/sighmonk/godot-agent-play/blob/${info.tag}/docs/development.md#releases-and-versioning) for install, update and versioning details.`,
    "",
  ].join("\n");
}

export function validateArchiveLayout({ zipBuffer, tag, rootDir = PACKAGE_ROOT } = {}) {
  const info = checkRelease({ tag: tag || undefined, rootDir });
  const rootPrefix = `godot-agent-play-${info.tag}/`;
  const entries = readZip(zipBuffer);
  const seen = new Set();
  const relativeFiles = [];
  for (const entry of entries) {
    if (!entry.name.startsWith(rootPrefix)) {
      throw new ReleaseError(`Archive entry is outside ${rootPrefix}: ${entry.name}`);
    }
    const relPath = entry.name.slice(rootPrefix.length);
    if (seen.has(relPath)) {
      throw new ReleaseError(`Duplicate archive entry: ${entry.name}`);
    }
    seen.add(relPath);
    const parts = relPath.split("/");
    const base = parts[parts.length - 1];
    if (
      parts.some((part) => FORBIDDEN_ARCHIVE_SEGMENTS.has(part)) ||
      FORBIDDEN_ARCHIVE_BASENAMES.has(base) ||
      base.startsWith(".env.") ||
      /\.(log|tmp|swp|swo)$/i.test(base)
    ) {
      throw new ReleaseError(`Archive contains an excluded file: ${entry.name}`);
    }
    relativeFiles.push(relPath);
  }
  relativeFiles.sort();
  const expectedFiles = collectArchiveFiles(rootDir)
    .map((file) => file.path)
    .sort();
  if (JSON.stringify(relativeFiles) !== JSON.stringify(expectedFiles)) {
    const actualSet = new Set(relativeFiles);
    const expectedSet = new Set(expectedFiles);
    const missing = expectedFiles.filter((item) => !actualSet.has(item));
    const extra = relativeFiles.filter((item) => !expectedSet.has(item));
    throw new ReleaseError(
      "Archive layout does not match the source tree " +
        `(missing: ${missing.slice(0, 5).join(", ") || "none"}; ` +
        `unexpected: ${extra.slice(0, 5).join(", ") || "none"}).`,
    );
  }
  for (const required of REQUIRED_ARCHIVE_FILES) {
    if (!seen.has(required)) {
      throw new ReleaseError(`Release archive is missing required file: ${required}`);
    }
  }
  const packageEntry = entries.find((entry) => entry.name === `${rootPrefix}package.json`);
  let archivedVersion;
  try {
    archivedVersion = JSON.parse(packageEntry.data.toString("utf8")).version;
  } catch (error) {
    throw new ReleaseError(`Archived package.json is invalid: ${error.message}`);
  }
  if (archivedVersion !== info.version) {
    throw new ReleaseError(
      `Archived package.json version ${archivedVersion} does not match release tag ${info.tag}.`,
    );
  }
  return { tag: info.tag, version: info.version, rootPrefix, files: relativeFiles };
}

function listFilesRecursive(dir, prefix = "") {
  const result = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      result.push(...listFilesRecursive(join(dir, entry.name), rel));
    } else if (entry.isFile()) {
      result.push(rel);
    }
  }
  return result;
}

function compareDirectories(sourceDir, targetDir, { addonVersion = "" } = {}) {
  const sourceFiles = listFilesRecursive(sourceDir).sort();
  const targetFiles = listFilesRecursive(targetDir).sort();
  const expectedTargetFiles = addonVersion
    ? [...sourceFiles, ADDON_MANIFEST_FILE].sort()
    : sourceFiles;
  if (JSON.stringify(expectedTargetFiles) !== JSON.stringify(targetFiles)) {
    throw new ReleaseError(
      `Installed addon file list differs from the release artifact: ${targetDir}`,
    );
  }
  for (const rel of sourceFiles) {
    const source = readFileSync(join(sourceDir, ...rel.split("/")));
    const target = readFileSync(join(targetDir, ...rel.split("/")));
    if (!source.equals(target)) {
      throw new ReleaseError(`Installed addon file differs from the release artifact: ${rel}`);
    }
  }
  if (addonVersion) {
    const inspection = inspectAddonDirectory(targetDir, { targetVersion: addonVersion });
    if (!inspection.valid || !inspection.upToDate) {
      throw new ReleaseError(
        `Installed addon manifest failed validation: ${
          inspection.issues.join("; ") || `version ${inspection.installedVersion} != ${addonVersion}`
        }`,
      );
    }
  }
}

function runExtractedCli(cliPath, args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== expectedStatus) {
    throw new ReleaseError(
      `Artifact CLI ${args.join(" ")} exited with ${result.status}: ${result.stderr.trim()}`,
    );
  }
  return result;
}

export function smokeTestRelease({ tag, artifactPath, rootDir = PACKAGE_ROOT } = {}) {
  const info = checkRelease({ tag: tag || undefined, rootDir });
  const tempRoot = mkdtempSync(join(tmpdir(), "gap-release-smoke-"));
  try {
    let resolvedArtifact = "";
    if (artifactPath) {
      resolvedArtifact = resolve(artifactPath);
      if (!existsSync(resolvedArtifact)) {
        throw new ReleaseError(`Release artifact not found: ${resolvedArtifact}`);
      }
    } else {
      resolvedArtifact = packageRelease({
        tag: info.tag,
        outDir: join(tempRoot, "dist"),
        rootDir,
      }).archivePath;
    }
    const zipBuffer = readFileSync(resolvedArtifact);
    const layout = validateArchiveLayout({ zipBuffer, tag: info.tag, rootDir });
    const extractedParent = join(tempRoot, "extracted");
    extractZip(zipBuffer, extractedParent);
    const extractedRoot = join(extractedParent, `godot-agent-play-${info.tag}`);
    if (!existsSync(extractedRoot) || !statSync(extractedRoot).isDirectory()) {
      throw new ReleaseError(`Extracted archive is missing ${extractedRoot}.`);
    }
    const cliPath = join(extractedRoot, "mcp-server", "bin", "godot-agent-play.js");
    const versionResult = runExtractedCli(cliPath, ["--version"]);
    const cliVersion = versionResult.stdout.trim();
    if (cliVersion !== layout.version) {
      throw new ReleaseError(
        `Artifact CLI --version reported ${JSON.stringify(cliVersion)}; expected ${layout.version}.`,
      );
    }

    const projectDir = join(tempRoot, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "project.godot"),
      'config_version=5\n\n[application]\n\nconfig/name="ReleaseSmoke"\n',
    );
    const installResult = runExtractedCli(cliPath, ["install-addon", projectDir]);
    if (!installResult.stdout.includes("Installed godot-agent-play addon into")) {
      throw new ReleaseError("Artifact install-addon did not report an installed addon.");
    }
    const installedDir = join(projectDir, "addons", "agent_play");
    compareDirectories(join(extractedRoot, "addons", "agent_play"), installedDir, {
      addonVersion: layout.version,
    });

    const refused = runExtractedCli(cliPath, ["install-addon", projectDir], 1);
    if (!refused.stderr.includes("--force")) {
      throw new ReleaseError("Artifact install-addon did not refuse overwriting without --force.");
    }
    runExtractedCli(cliPath, ["install-addon", projectDir, "--force"]);
    compareDirectories(join(extractedRoot, "addons", "agent_play"), installedDir, {
      addonVersion: layout.version,
    });

    return {
      tag: layout.tag,
      version: layout.version,
      archivePath: resolvedArtifact,
      files: layout.files.length,
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function usage() {
  return [
    "godot-agent-play release helper",
    "",
    "Usage:",
    "  node mcp-server/scripts/release.mjs check [--tag vX.Y.Z]",
    "  node mcp-server/scripts/release.mjs notes [--tag vX.Y.Z] [--out <file>]",
    "  node mcp-server/scripts/release.mjs package [--tag vX.Y.Z] [--out <dir>]",
    "  node mcp-server/scripts/release.mjs smoke [--tag vX.Y.Z] [--artifact <zip>]",
    "  node mcp-server/scripts/release.mjs asset-store [--tag vX.Y.Z] [--out <dir>] [--artifact <zip>]",
    "  node mcp-server/scripts/release.mjs asset-store-smoke [--tag vX.Y.Z] [--artifact <zip>] [--godot <path>]",
    "",
    "When --tag is omitted, v<package.json version> is used. `package` writes",
    "godot-agent-play-<tag>.zip to --out (default: dist). `smoke` builds and tests the archive,",
    "or tests --artifact if provided. `asset-store` builds the addon-only Godot Asset Store archive",
    "(or validates --artifact), and `asset-store-smoke` extracts it into a temporary Godot project",
    "and runs the fixture scenario with Godot.",
    "",
  ].join("\n");
}

export function parseReleaseArgs(argv) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { command: "help" };
  }
  const command = argv[0];
  const allowed = {
    check: new Set(["--tag"]),
    notes: new Set(["--tag", "--out"]),
    package: new Set(["--tag", "--out"]),
    smoke: new Set(["--tag", "--artifact"]),
    "asset-store": new Set(["--tag", "--out", "--artifact"]),
    "asset-store-smoke": new Set(["--tag", "--artifact", "--godot"]),
  }[command];
  if (!allowed) {
    throw new ReleaseError(
      `Unknown release command: ${command}. Expected check, notes, package, smoke, asset-store or asset-store-smoke.`,
    );
  }
  const options = { command, tag: "", out: "", artifact: "", godot: "" };
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    const equals = arg.indexOf("=");
    const name = equals >= 0 ? arg.slice(0, equals) : arg;
    if (!allowed.has(name)) {
      throw new ReleaseError(`Unknown ${command} option: ${arg}`);
    }
    let value;
    if (equals >= 0) {
      value = arg.slice(equals + 1);
    } else {
      value = argv[++index];
      if (value === undefined || value.startsWith("--")) {
        throw new ReleaseError(`Option ${name} requires a value.`);
      }
    }
    if (value === "") {
      throw new ReleaseError(`Option ${name} requires a value.`);
    }
    if (name === "--tag") {
      options.tag = value;
    } else if (name === "--out") {
      options.out = value;
    } else if (name === "--godot") {
      options.godot = value;
    } else {
      options.artifact = value;
    }
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseReleaseArgs(argv);
  } catch (error) {
    if (error instanceof ReleaseError) {
      process.stderr.write(`${error.message}\n\n${usage()}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  if (options.command === "help") {
    process.stdout.write(usage());
    return;
  }
  try {
    if (options.command === "check") {
      const info = checkRelease({ tag: options.tag || undefined });
      process.stdout.write(
        `Release ${info.tag} is ready: package.json, SERVER_VERSION and CHANGELOG.md agree ` +
          `(version ${info.version}).\n`,
      );
    } else if (options.command === "notes") {
      const notes = buildReleaseNotes({ tag: options.tag || undefined });
      if (options.out) {
        const outPath = resolve(options.out);
        writeFileSync(outPath, notes);
        process.stdout.write(`Wrote release notes to ${outPath}\n`);
      } else {
        process.stdout.write(notes);
      }
    } else if (options.command === "package") {
      const result = packageRelease({
        tag: options.tag || undefined,
        outDir: options.out || "dist",
      });
      process.stdout.write(
        `Built ${result.archivePath} (${result.files.length} files, ${result.bytes} bytes).\n`,
      );
    } else if (options.command === "asset-store") {
      if (options.artifact) {
        const artifactPath = resolve(options.artifact);
        if (!existsSync(artifactPath)) {
          throw new ReleaseError(`Asset Store archive not found: ${artifactPath}`);
        }
        const layout = validateAssetStoreLayout({
          zipBuffer: readFileSync(artifactPath),
          tag: options.tag || undefined,
        });
        process.stdout.write(
          `Asset Store archive OK: ${artifactPath} (${layout.files.length} files, ` +
            `version ${layout.version}).\n`,
        );
      } else {
        const result = packageAssetStore({
          tag: options.tag || undefined,
          outDir: options.out || "dist",
        });
        process.stdout.write(
          `Built ${result.archivePath} (${result.files.length} files, ${result.bytes} bytes).\n`,
        );
      }
    } else if (options.command === "asset-store-smoke") {
      const result = smokeTestAssetStore({
        tag: options.tag || undefined,
        artifactPath: options.artifact || undefined,
        godotPath: options.godot || undefined,
      });
      process.stdout.write(
        `Asset Store smoke test passed for ${result.tag}: ${result.files} files, ${result.done}.\n`,
      );
    } else {
      const result = smokeTestRelease({
        tag: options.tag || undefined,
        artifactPath: options.artifact || undefined,
      });
      process.stdout.write(
        `Release smoke test passed for ${result.tag}: ${result.files} files, ` +
          `CLI --version ${result.version}, install-addon OK.\n`,
      );
    }
  } catch (error) {
    if (error instanceof ReleaseError) {
      process.stderr.write(`release error: ${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main(process.argv.slice(2));
}
