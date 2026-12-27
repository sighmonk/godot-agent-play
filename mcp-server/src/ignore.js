// Small gitignore-style glob matcher used by doctor warnings and init's .gitignore check.
// It intentionally supports the subset of patterns this tool emits and documents.

function normalizePath(value) {
  return String(value)
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/");
}

function globBody(pattern) {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}

export function compileIgnorePattern(rawPattern) {
  let pattern = String(rawPattern).trim();
  if (pattern === "" || pattern.startsWith("#")) {
    return null;
  }
  if (pattern.startsWith("res://")) {
    pattern = pattern.slice("res://".length);
  }
  let anchored = false;
  if (pattern.startsWith("/")) {
    anchored = true;
    pattern = pattern.slice(1);
  }
  pattern = pattern.replace(/\/+/g, "/");
  if (pattern.endsWith("/")) {
    pattern = pattern.slice(0, -1);
  }
  if (pattern === "") {
    return null;
  }
  const body = globBody(pattern);
  const regexText = anchored || pattern.includes("/")
    ? `^${body}(?:/.*)?$`
    : `(?:^|/)${body}(?:/.*)?$`;
  return new RegExp(regexText);
}

export function isPathIgnored(relativePath, ignoreText) {
  const normalizedPath = normalizePath(relativePath);
  let ignored = false;
  for (const rawLine of String(ignoreText).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    let pattern = line;
    let negated = false;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    } else if (pattern.startsWith("\\#") || pattern.startsWith("\\!")) {
      pattern = pattern.slice(1);
    }
    const regex = compileIgnorePattern(pattern);
    if (regex && regex.test(normalizedPath)) {
      ignored = !negated;
    }
  }
  return ignored;
}
