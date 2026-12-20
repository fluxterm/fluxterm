import { readFileSync, readdirSync } from "node:fs";
import { extname, join, relative } from "node:path";

const root = process.cwd();
const failures = [];
const sourceRoots = ["src", "src-tauri", "crates"];
const textExtensions = new Set([".rs", ".ts", ".tsx", ".js", ".mjs"]);
const ignoredDirs = new Set([".git", "node_modules", "dist", "target"]);
const legacyApiNames = [
  ["Telemetry", "Level"].join(""),
  ["log", "Telemetry"].join(""),
  ["log_", "telemetry"].join(""),
  ["fluxterm_", "telemetry"].join(""),
];
const legacyModuleNames = [
  ["fluxterm-", "telemetry"].join(""),
  ["shared/logging/", "telemetry"].join(""),
];
const legacyApiPattern = new RegExp(
  `\\b(?:${legacyApiNames.join("|")})\\b|${legacyModuleNames.join("|")}`,
  "u",
);
const directConsolePattern = /\bconsole\.(?:log|debug|info|warn|error)\s*\(/gu;
// 检查日志实参和格式串插值，避免将业务原文或连续指标直接输出。
const sensitive =
  /\b(?:password|passphrase|private_?key|api_?key|token|cookie|authorization|username|user|(?:local|remote|file)?path|file_?name|terminal_?(?:input|output)|command|selection_?text|clipboard_?text|messages|prompt|response|details|stack)\b/iu;
const metrics =
  /\b(?:fps|throughput|cpuUsage|frameTime|metricBatch|histogram)\b/iu;

function fail(file, line, message) {
  failures.push(`${file}${line ? `:${line}` : ""} ${message}`);
}

function lineOf(text, index) {
  return text.slice(0, index).split(/\r?\n/u).length;
}

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ignoredDirs.has(entry.name)) {
        files.push(...walk(join(directory, entry.name)));
      }
      continue;
    }
    if (entry.isFile() && textExtensions.has(extname(entry.name))) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

function rel(path) {
  return relative(root, path).replaceAll("\\", "/");
}

function findCallBlocks(text, calleePattern) {
  const blocks = [];
  for (const match of text.matchAll(calleePattern)) {
    const start = match.index;
    const open = text.indexOf("(", start);
    if (open < 0) continue;
    let depth = 0;
    let quote = null;
    let escaped = false;
    for (let index = open; index < text.length; index += 1) {
      const char = text[index];
      if (quote) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === quote) {
          quote = null;
        }
        continue;
      }
      if (char === '"' || char === "'" || char === "`") {
        quote = char;
        continue;
      }
      if (char === "(") depth += 1;
      if (char === ")") {
        depth -= 1;
        if (depth === 0) {
          blocks.push({ start, text: text.slice(start, index + 1) });
          break;
        }
      }
    }
  }
  return blocks;
}

/** 保留安全边界检查，业务日志无需登记事件。 */
function checkSource(path) {
  const name = rel(path);
  const text = readFileSync(path, "utf8");
  const rust = name.endsWith(".rs");
  if (legacyApiPattern.test(text) || /\blog_event!\s*\(/u.test(text)) {
    fail(name, 0, "legacy logging API is forbidden");
  }
  if (rust) {
    if (
      !name.startsWith("crates/logging/") &&
      /\b(?:trace|debug|info|warn|error|log)!\s*\(/u.test(text)
    ) {
      fail(name, 0, "use fluxterm-logging");
    }
  } else if (name.startsWith("src/")) {
    for (const match of text.matchAll(directConsolePattern)) {
      fail(name, lineOf(text, match.index), "console logging is forbidden");
    }
    if (
      !name.startsWith("src/shared/logging/") &&
      text
        .replace(
          /import\s*\{\s*attachConsole\s*\}\s*from\s*["']@tauri-apps\/plugin-log["']/gu,
          "",
        )
        .includes("@tauri-apps/plugin-log")
    ) {
      fail(name, 0, "use shared/logging");
    }
  }
  const pattern = rust
    ? /\blog_line!\s*\(/gu
    : /\blog(?:Debug|Info|Warn|Error)\s*\(/gu;
  for (const call of findCallBlocks(text, pattern)) {
    const line = lineOf(text, call.start);
    const header = rust
      ? /^log_line!\s*\(\s*(?:Debug|Info|Warn|Error)\s*,\s*"([a-z][a-z0-9]*)"\s*,\s*"([^"]+)"\s*[,)]/u
      : /^log\w+\s*\(\s*"([a-z][a-z0-9]*)"\s*,\s*"([^"]+)"\s*[,)]/u;
    const match = call.text.match(header);
    if (!match) {
      fail(
        name,
        line,
        "expected a short module and an English message template",
      );
      continue;
    }
    const args = call.text.slice(match[0].length);
    const interpolations = match[2].match(/\{[^}]*\}/gu) ?? [];
    if (
      sensitive.test(args) ||
      interpolations.some((value) => sensitive.test(value)) ||
      /\b(?:serde_json|JSON\.stringify|json!)/u.test(args)
    ) {
      fail(name, line, "unsafe log argument");
    }
    if (metrics.test(call.text))
      fail(name, line, "use the independent performance telemetry API");
  }
}

for (const directory of sourceRoots) {
  for (const path of walk(join(root, directory))) checkSource(path);
}

if (failures.length > 0) {
  process.stderr.write(`Logging check failed:\n- ${failures.join("\n- ")}\n`);
  process.exit(1);
}

process.stdout.write("Logging check passed.\n");
