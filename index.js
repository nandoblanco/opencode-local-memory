#!/usr/bin/env node
"use strict";

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MemoryRpc } from "./rpc.js";
import { configureIntegrity, serializeMemoryWrite, validateFactWrite, commitMemoryFiles, readInstructionSources, placementWarnings, auditMemory } from "./integrity.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const cliName = "open" + "code";

let embedderPromise = null;
let activeSyncPromise = null;
let cachedEntries = null;
let cachedRootDir = "";
let cachedMtime = 0;
let cachedVersion = 0;
let cachedTopicSlugs = null;
let cachedTopicsRootDir = "";
let lastContextKey = "";
let lastContextText = "";
let cachedCorpusStats = null;
const queryVecCache = new Map();
const parsedFileCache = new Map();

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "for",
  "from", "had", "has", "have", "how", "if", "in", "into", "is", "it",
  "its", "not", "of", "on", "or", "our", "out", "so", "that", "the",
  "their", "then", "there", "these", "they", "this", "to", "use", "used",
  "using", "was", "we", "were", "what", "when", "where", "which", "who",
  "why", "will", "with", "you", "your"
]);

function tokenizeText(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .map(function (t) { return t.replace(/^[._-]+|[._-]+$/g, ""); })
    .filter(function (t) { return t.length >= 2; });
}

const DEFAULT_UMBRELLA_DIRS = [
  "git", "clients", "projects", "opencode-plugins",
  "repos", "workspace", "code", "dev", "src", "users", "home"
];
const EXTRA_UMBRELLA_DIRS = new Set();

function registerUmbrellaDirs(list) {
  const items = Array.isArray(list)
    ? list
    : String(list || "").split(",");
  for (const item of items) {
    const slug = slugifyScopePart(item);
    if (slug) EXTRA_UMBRELLA_DIRS.add(slug);
  }
}

function getUmbrellaDirs() {
  const set = new Set(DEFAULT_UMBRELLA_DIRS);
  for (const d of EXTRA_UMBRELLA_DIRS) set.add(d);
  if (process.env.OPENCODE_MEMORY_UMBRELLA_DIRS) {
    for (const part of String(process.env.OPENCODE_MEMORY_UMBRELLA_DIRS).split(",")) {
      const slug = slugifyScopePart(part);
      if (slug) set.add(slug);
    }
  }
  return set;
}

function slugifyScopePart(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function isUmbrellaProject(raw) {
  const val = String(raw || "").trim();
  if (!val || val.toLowerCase() === "global" || val.toLowerCase() === "all" || val === "*") return true;
  const umbrella = getUmbrellaDirs();
  const norm = val.replace(/\\/g, "/").replace(/\/+$/, "");
  const clientMatch = norm.match(/(?:^|\/)(?:clients|projects)\/([a-z0-9._-]+)/i);
  if (clientMatch && !umbrella.has(slugifyScopePart(clientMatch[1]))) {
    return false;
  }
  const gitNested = norm.match(/(?:^|\/)git\/([a-z0-9._-]+)\/([a-z0-9._-]+)/i);
  if (gitNested && umbrella.has(slugifyScopePart(gitNested[1])) && !umbrella.has(slugifyScopePart(gitNested[2]))) {
    return false;
  }
  const gitDirect = norm.match(/(?:^|\/)git\/([a-z0-9._-]+)/i);
  if (gitDirect && !umbrella.has(slugifyScopePart(gitDirect[1]))) return false;
  const base = slugifyScopePart(path.posix.basename(norm) || norm);
  return !base || umbrella.has(base);
}

function normalizeProjectScope(raw) {
  const val = String(raw || "").trim();
  if (!val || val.toLowerCase() === "global" || val === "*") return "global";
  if (val.toLowerCase() === "all") return "all";
  const umbrella = getUmbrellaDirs();
  const norm = val.replace(/\\/g, "/").replace(/\/+$/, "");

  if (/^(cms|git)\/[a-z0-9-_]+$/i.test(norm)) {
    const parts = norm.split("/");
    return parts[0].toLowerCase() + "/" + slugifyScopePart(parts[1]);
  }

  const clientMatch = norm.match(/(?:^|\/)(?:clients|projects)\/([a-z0-9._-]+)/i);
  if (clientMatch && !umbrella.has(slugifyScopePart(clientMatch[1]))) {
    return "cms/" + slugifyScopePart(clientMatch[1]);
  }

  const gitNested = norm.match(/(?:^|\/)git\/([a-z0-9._-]+)\/([a-z0-9._-]+)/i);
  if (gitNested && umbrella.has(slugifyScopePart(gitNested[1])) && !umbrella.has(slugifyScopePart(gitNested[2]))) {
    return "git/" + slugifyScopePart(gitNested[2]);
  }

  const gitRepo = norm.match(/(?:^|\/)git\/([a-z0-9._-]+)/i);
  if (gitRepo && !umbrella.has(slugifyScopePart(gitRepo[1]))) {
    return "git/" + slugifyScopePart(gitRepo[1]);
  }

  const base = slugifyScopePart(path.posix.basename(norm) || norm);
  if (!base || umbrella.has(base)) return "global";
  return base;
}

function getProjectLeaf(scope) {
  const norm = normalizeProjectScope(scope);
  const idx = norm.lastIndexOf("/");
  return idx !== -1 ? norm.slice(idx + 1) : norm;
}

function projectSlugsEquivalent(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const leafA = getProjectLeaf(a);
  const leafB = getProjectLeaf(b);
  if (leafA === leafB) return true;
  if (("u" + leafA === leafB || "u" + leafB === leafA) && Math.min(leafA.length, leafB.length) >= 4) {
    return true;
  }
  return false;
}

function matchesProjectScope(entryProject, targetProject, includeGlobal) {
  const eProj = normalizeProjectScope(entryProject);
  if (Array.isArray(targetProject)) {
    if (targetProject.length === 0) return true;
    if (includeGlobal !== false && eProj === "global") return true;
    return targetProject.some(function (t) { return projectSlugsEquivalent(eProj, normalizeProjectScope(t)); });
  }
  const tProj = normalizeProjectScope(targetProject);
  if (tProj === "all" || tProj === "global") {
    if (includeGlobal === false && tProj === "global") return eProj === "global";
    return true;
  }
  if (projectSlugsEquivalent(eProj, tProj)) return true;
  if (includeGlobal !== false && eProj === "global") return true;
  return false;
}

function detectProjectsFromText(text, entries) {
  if (!text) return [];
  const raw = String(text);
  const norm = raw.replace(/\\/g, "/");
  const umbrella = getUmbrellaDirs();
  const detected = new Set();

  const pathPatterns = [
    /(?:^|[\s"'`(])(?:[a-z]:)?[^\s"'`)]*?\/(?:clients|projects)\/([a-z0-9._-]+)/gi,
    /(?:^|[\s"'`(])(?:[a-z]:)?[^\s"'`)]*?\/git\/([a-z0-9._-]+)\/([a-z0-9._-]+)/gi,
    /(?:^|[\s"'`(])(?:[a-z]:)?[^\s"'`)]*?\/git\/([a-z0-9._-]+)/gi,
    /\b(?:cms|git)\/([a-z0-9._-]+)\b/gi
  ];

  for (const re of pathPatterns) {
    let m;
    while ((m = re.exec(norm)) !== null) {
      const candidate = m[2] && umbrella.has(slugifyScopePart(m[1])) ? m[2] : m[1];
      const slug = slugifyScopePart(candidate);
      if (slug && !umbrella.has(slug)) {
        detected.add(slug);
      }
    }
  }

  const tokens = new Set(tokenizeText(raw));
  if (Array.isArray(entries)) {
    const knownProjects = new Set();
    for (const e of entries) {
      if (e.project && e.project !== "global") {
        knownProjects.add(getProjectLeaf(e.project));
      }
    }
    for (const proj of knownProjects) {
      if (tokens.has(proj)) {
        detected.add(proj);
      } else if (proj.length >= 4 && tokens.has("u" + proj)) {
        detected.add(proj);
      } else if (proj.startsWith("u") && proj.length >= 5 && tokens.has(proj.slice(1))) {
        detected.add(proj);
      }
    }
  }

  return Array.from(detected);
}

function resolveMemoryDir(customDir) {
  if (customDir) {
    if (customDir.startsWith("~")) {
      return path.join(os.homedir(), customDir.slice(1));
    }
    return path.resolve(customDir);
  }
  if (process.env.OPENCODE_MEMORY_DIR) {
    return path.resolve(process.env.OPENCODE_MEMORY_DIR);
  }
  const localParent = path.resolve(__dirname, "..");
  if (fs.existsSync(path.join(localParent, "memory.md")) && fs.existsSync(path.join(localParent, "topics"))) {
    return localParent;
  }
  const configBase = process.env.XDG_CONFIG_HOME
    ? path.resolve(process.env.XDG_CONFIG_HOME)
    : path.join(os.homedir(), ".config");
  return path.join(configBase, cliName, "memory");
}

function resolveConfigDir(customConfigDir) {
  if (customConfigDir) {
    if (customConfigDir.startsWith("~")) {
      return path.join(os.homedir(), customConfigDir.slice(1));
    }
    return path.resolve(customConfigDir);
  }
  if (process.env.OPENCODE_CONFIG_DIR) {
    return path.resolve(process.env.OPENCODE_CONFIG_DIR);
  }
  const configBase = process.env.XDG_CONFIG_HOME
    ? path.resolve(process.env.XDG_CONFIG_HOME)
    : path.join(os.homedir(), ".config");
  return path.join(configBase, cliName);
}

function findPluginsArraySpan(raw) {
  const keyRe = /"plugins"\s*:\s*\[/g;
  const match = keyRe.exec(raw);
  if (!match) return null;
  const openBracketIdx = match.index + match[0].length - 1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openBracketIdx; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      const nl = raw.indexOf("\n", i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const endComment = raw.indexOf("*/", i + 2);
      if (endComment === -1) break;
      i = endComment + 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        return {
          start: match.index,
          openEnd: openBracketIdx + 1,
          closeStart: i,
          end: i + 1
        };
      }
    }
  }
  return null;
}

function findLastCodeCharIndex(str) {
  let lastIdx = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      lastIdx = i;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === "/" && str[i + 1] === "/") {
      const nl = str.indexOf("\n", i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "/" && str[i + 1] === "*") {
      const endComment = str.indexOf("*/", i + 2);
      if (endComment === -1) break;
      i = endComment + 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      lastIdx = i;
      continue;
    }
    if (!/\s/.test(ch)) {
      lastIdx = i;
    }
  }
  return lastIdx;
}

function addPluginToJsoncFile(filePath, schemaUrl, pluginEntryStr, pkgName) {
  if (!fs.existsSync(filePath)) {
    const content = [
      "{",
      '  "$schema": "' + schemaUrl + '",',
      '  "plugins": [',
      "    " + pluginEntryStr,
      "  ]",
      "}",
      ""
    ].join("\n");
    fs.writeFileSync(filePath, content, "utf8");
    return "created";
  }

  const raw = fs.readFileSync(filePath, "utf8");
  if (raw.includes(pkgName)) {
    return "already-present";
  }

  const span = findPluginsArraySpan(raw);
  if (span) {
    const open = raw.slice(span.start, span.openEnd);
    const body = raw.slice(span.openEnd, span.closeStart);
    const close = raw.slice(span.closeStart, span.end);
    const lastCodeIdx = findLastCodeCharIndex(body);
    let replacement;
    if (lastCodeIdx === -1) {
      replacement = open + "\n    " + pluginEntryStr + "\n  " + close;
    } else {
      const needsComma = body[lastCodeIdx] !== ",";
      const withComma = needsComma
        ? body.slice(0, lastCodeIdx + 1) + "," + body.slice(lastCodeIdx + 1)
        : body;
      const trimmedBody = withComma.replace(/\s*$/, "");
      replacement = open + trimmedBody + "\n    " + pluginEntryStr + "\n  " + close;
    }
    const updated = raw.slice(0, span.start) + replacement + raw.slice(span.end);
    fs.writeFileSync(filePath, updated, "utf8");
    return "updated";
  }

  const lastBrace = raw.lastIndexOf("}");
  if (lastBrace !== -1) {
    const beforeSlice = raw.slice(0, lastBrace);
    const lastCodeIdx = findLastCodeCharIndex(beforeSlice);
    const lastChar = lastCodeIdx !== -1 ? beforeSlice[lastCodeIdx] : "{";
    const needsComma = lastChar !== "{" && lastChar !== ",";
    const withComma = (needsComma && lastCodeIdx !== -1)
      ? beforeSlice.slice(0, lastCodeIdx + 1) + "," + beforeSlice.slice(lastCodeIdx + 1)
      : beforeSlice;
    const before = withComma.replace(/\s*$/, "");
    const updated = before + '\n  "plugins": [\n    ' + pluginEntryStr + "\n  ]\n}\n";
    fs.writeFileSync(filePath, updated, "utf8");
    return "updated";
  }

  return "skipped";
}

async function installPlugin(options) {
  const opts = options || {};
  const configDir = resolveConfigDir(opts.configDir);
  const rootDir = resolveMemoryDir(opts.directory);
  const pkgName = "@nandoblanco/opencode-local-memory";
  const matchKey = "opencode-local-memory";

  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }

  const serverConfigFile = fs.existsSync(path.join(configDir, cliName + ".json")) && !fs.existsSync(path.join(configDir, cliName + ".jsonc"))
    ? path.join(configDir, cliName + ".json")
    : path.join(configDir, cliName + ".jsonc");

  const serverEntryStr = opts.directory
    ? JSON.stringify({ package: pkgName, options: { directory: opts.directory } })
    : JSON.stringify(pkgName);

  const serverStatus = addPluginToJsoncFile(serverConfigFile, "https://" + cliName + ".ai/config.json", serverEntryStr, matchKey);

  ensureMemoryLayout(rootDir);
  const importResult = opts.importExisting
    ? await importExistingMemory(rootDir, {
        dbPath: opts.dbPath,
        agentsFiles: opts.agentsFiles,
        projectDir: opts.projectDir,
        limit: opts.limit,
        skipSync: true
      })
    : null;
  const syncResult = opts.skipSync ? { total: 0, embedded: 0, reused: 0, vecFile: path.join(rootDir, "vectors.json") } : await syncVectors(rootDir);

  return {
    configDir: configDir,
    serverConfigFile: serverConfigFile,
    serverStatus: serverStatus,
    memoryDir: rootDir,
    importResult: importResult,
    syncResult: syncResult
  };
}

function ensureMemoryLayout(rootDir) {
  const topicDir = path.join(rootDir, "topics");
  const sessionDir = path.join(rootDir, "sessions");
  const indexFile = path.join(rootDir, "memory.md");
  const sessionReadme = path.join(sessionDir, "README.md");

  if (!fs.existsSync(rootDir)) fs.mkdirSync(rootDir, { recursive: true });
  if (!fs.existsSync(topicDir)) fs.mkdirSync(topicDir, { recursive: true });
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

  const starterTopics = [
    { slug: "preferences", title: "# Preferences\n", desc: "user coding style and workflow preferences" },
    { slug: "decisions", title: "# Decisions\n", desc: "architectural and cross-project decisions" },
    { slug: "environment", title: "# Environment\n", desc: "machine, OS, and tooling facts" },
    { slug: "agent-behavior", title: "# Agent Behavior\n", desc: "corrections and operational protocols" }
  ];

  if (!fs.existsSync(indexFile)) {
    const starterIndex = [
      "# Global Memory Index",
      "",
      "## Topic files",
      "",
      ...starterTopics.map(function (t) { return "- `topics/" + t.slug + ".md` - " + t.desc; }),
      "",
      "## Session summaries",
      "",
      "- `sessions/YYYY-MM-DD_slug-NN.md` - distilled record of significant work sessions",
      ""
    ].join("\n");
    fs.writeFileSync(indexFile, starterIndex, "utf8");

    for (const t of starterTopics) {
      const tf = path.join(topicDir, t.slug + ".md");
      if (!fs.existsSync(tf)) fs.writeFileSync(tf, t.title, "utf8");
    }
  }

  if (!fs.existsSync(sessionReadme)) {
    fs.writeFileSync(
      sessionReadme,
      "# Session Checkpoints\n\nNumbered session summaries (`YYYY-MM-DD_slug-NN.md`) created by `memory_checkpoint` or automatic session compaction.\n",
      "utf8"
    );
  }
}

async function getEmbedder() {
  if (embedderPromise) return embedderPromise;
  embedderPromise = (async function () {
    let pipelineFn;
    try {
      const mod = await import("@huggingface/transformers");
      pipelineFn = mod.pipeline;
    } catch {
      const fallbackPath = path.resolve(__dirname, "node_modules/@huggingface/transformers/dist/transformers.node.mjs");
      const fallbackUrl = new URL("file:///" + fallbackPath.replace(/\\/g, "/")).href;
      const mod = await import(fallbackUrl);
      pipelineFn = mod.pipeline;
    }
    return pipelineFn("feature-extraction", "Xenova/all-MiniLM-L6-v2", { device: "cpu", dtype: "q8" });
  })().catch(function (err) {
    embedderPromise = null;
    throw err;
  });
  return embedderPromise;
}

function runSubprocessCli(args) {
  return new Promise(function (resolve, reject) {
    const baseEnv = Object.assign({}, process.env, { OPENCODE_MEMORY_SUBPROCESS: "1" });
    execFile("node", [__filename].concat(args), { env: baseEnv, windowsHide: true, timeout: 120000 }, function (err, stdout) {
      if (!err) return resolve(String(stdout || ""));
      const bunEnv = Object.assign({}, baseEnv, { BUN_BE_BUN: "1" });
      execFile(process.execPath, [__filename].concat(args), { env: bunEnv, windowsHide: true, timeout: 120000 }, function (err2, stdout2) {
        if (err2) return reject(err);
        resolve(String(stdout2 || ""));
      });
    });
  });
}

async function embedText(text) {
  const key = String(text || "").trim().toLowerCase();
  if (queryVecCache.has(key)) {
    return queryVecCache.get(key);
  }
  const embed = await getEmbedder();
  const out = await embed(text, { pooling: "mean", normalize: true });
  const vec = Array.from(out.data, function (v) {
    return Math.round(v * 1e6) / 1e6;
  });
  if (out && typeof out.dispose === "function") {
    try {
      out.dispose();
    } catch {
      // ignore dispose errors
    }
  }
  if (queryVecCache.size >= 128) {
    const firstKey = queryVecCache.keys().next().value;
    queryVecCache.delete(firstKey);
  }
  queryVecCache.set(key, vec);
  return vec;
}

function parseTopicEntries(rootDir) {
  const topicDir = path.join(rootDir, "topics");
  if (!fs.existsSync(topicDir)) return [];
  const files = fs.readdirSync(topicDir).filter(function (f) { return f.endsWith(".md"); });
  const entries = [];

  for (const file of files) {
    const fullPath = path.join(topicDir, file);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    const cached = parsedFileCache.get(fullPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      for (const item of cached.entries) {
        entries.push(Object.assign({}, item));
      }
      continue;
    }

    const text = fs.readFileSync(fullPath, "utf8").replace(/\r\n/g, "\n");
    const blocks = text.split(/\n(?=- id: )/).filter(function (b) { return b.trim().startsWith("- id: "); });
    const fileEntries = [];
    for (const block of blocks) {
      const idMatch = block.match(/- id:\s*(\S+)/);
      const dateMatch = block.match(/date:\s*(\S+)/);
      const tagsMatch = block.match(/tags:\s*\[([^\]]*)\]/);
      const projectMatch = block.match(/^\s*project:\s*(.+)$/m);
      const coreMatch = block.match(/^\s*core:\s*(true|false)\s*$/mi);
      const factMatch = block.match(/fact:\s*(.+)/);
      if (idMatch && factMatch) {
        const tagsStr = tagsMatch ? tagsMatch[1].trim() : "";
        const hasCoreTag = /(?:^|,)\s*core\s*(?:,|$)/i.test(tagsStr);
        const isCore = coreMatch ? coreMatch[1].toLowerCase() === "true" : hasCoreTag;
        const proj = projectMatch ? normalizeProjectScope(projectMatch[1].trim()) : "global";
        const entry = {
          id: idMatch[1].trim(),
          date: dateMatch ? dateMatch[1].trim() : "",
          file: "topics/" + file,
          tags: tagsStr,
          fact: factMatch[1].trim()
        };
        if (proj !== "global") entry.project = proj;
        if (isCore) entry.core = true;
        fileEntries.push(entry);
        entries.push(Object.assign({}, entry));
      }
    }
    parsedFileCache.set(fullPath, { mtimeMs: stat.mtimeMs, entries: fileEntries });
  }
  return entries;
}

function parseSessionEntries(rootDir) {
  const sessionDir = path.join(rootDir, "sessions");
  if (!fs.existsSync(sessionDir)) return [];
  const files = fs.readdirSync(sessionDir).filter(function (f) {
    return f.endsWith(".md") && f.toLowerCase() !== "readme.md";
  });
  const entries = [];

  for (const file of files) {
    const fullPath = path.join(sessionDir, file);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    const cached = parsedFileCache.get(fullPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      for (const item of cached.entries) {
        entries.push(Object.assign({}, item));
      }
      continue;
    }

    const raw = fs.readFileSync(fullPath, "utf8").replace(/\r\n/g, "\n");
    const base = file.replace(/\.md$/, "");
    const titleMatch = raw.match(/^#\s+(.+)$/m);
    const title = titleMatch ? titleMatch[1].trim() : base;
    if (
      title.startsWith("Auto Compaction Checkpoint (") &&
      raw.includes("Automatic checkpoint captured at session compaction.")
    ) {
      parsedFileCache.set(fullPath, { mtimeMs: stat.mtimeMs, entries: [] });
      continue;
    }
    const dateMatch = base.match(/^(\d{4}-\d{2}-\d{2})_(.+)$/);
    const date = dateMatch ? dateMatch[1] : "";
    const slug = dateMatch ? dateMatch[2] : base;
    const tags = slug.replace(/-\d+$/, "").split(/[-_]+/).filter(Boolean).join(", ");
    const projMatch = raw.match(/^\*\*Project\*\*:\s*(.+)$/m);
    const proj = projMatch ? normalizeProjectScope(projMatch[1].trim()) : "global";

    const sections = [];
    const targetHeadings = [
      "What was built/fixed/decided",
      "Key decisions",
      "Problems solved",
      "Gotchas / live traps",
      "Patterns discovered",
      "Outcome"
    ];

    for (const heading of targetHeadings) {
      const re = new RegExp("##\\s+" + heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\n([\\s\\S]*?)(?=\\n##\\s+|$)", "i");
      const m = raw.match(re);
      if (m && m[1].trim()) {
        const stripped = m[1]
          .replace(/^#\s+Session Handoff:[^\n]*\n?/gim, "")
          .replace(/^-\s+\*\*(?:Date|Previous Session ID|Project|Working Directory|Reason for Handoff)\*\*:[^\n]*\n?/gim, "")
          .replace(/^#{2,4}\s+/gm, "");
        const cleaned = stripped.trim().replace(/\n+/g, " ").replace(/\s+/g, " ");
        if (cleaned) {
          sections.push(heading + ": " + cleaned);
        }
      }
    }

    const factText = title + " — " + (sections.join(" | ").slice(0, 240) || raw.replace(/\s+/g, " ").slice(0, 240));
    const entry = {
      id: "session:" + base,
      date: date,
      file: "sessions/" + file,
      tags: tags,
      fact: factText
    };
    if (proj !== "global") entry.project = proj;
    parsedFileCache.set(fullPath, { mtimeMs: stat.mtimeMs, entries: [entry] });
    entries.push(Object.assign({}, entry));
  }
  return entries;
}

function serializeEntryLine(e) {
  if (e._jsonLine) return e._jsonLine;
  const obj = {
    id: e.id,
    date: e.date,
    file: e.file,
    tags: e.tags,
    fact: e.fact
  };
  if (e.project && e.project !== "global") obj.project = e.project;
  if (e.core === true) obj.core = true;
  obj.vector = e.vector;
  e._jsonLine = "  " + JSON.stringify(obj);
  return e._jsonLine;
}

function serializeVectorsJson(entries) {
  if (!entries || entries.length === 0) return "[]\n";
  const lines = entries.map(serializeEntryLine);
  return "[\n" + lines.join(",\n") + "\n]\n";
}

function writeVectorsAtomic(vecFile, content) {
  const tmpFile = vecFile + ".tmp." + process.pid;
  try {
    fs.writeFileSync(tmpFile, content, "utf8");
    fs.renameSync(tmpFile, vecFile);
  } catch {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup error
    }
    fs.writeFileSync(vecFile, content, "utf8");
  }
}

function prepareEntryCacheFields(item) {
  if (!item) return;
  if (!item._haystack) {
    item._haystack = (
      item.id + " " +
      item.tags + " " +
      item.fact + " " +
      item.file +
      (item.project ? " " + item.project : "")
    ).toLowerCase();
  }
  if (!item._idTokens) {
    item._idTokens = new Set(tokenizeText(item.id));
    item._tagTokens = new Set(tokenizeText(item.tags));
    item._fileTokens = new Set(tokenizeText(item.file));
    const factToks = tokenizeText(item.fact);
    const tf = new Map();
    for (const t of factToks) {
      tf.set(t, (tf.get(t) || 0) + 1);
    }
    item._factTf = tf;
    item._docLen = factToks.length + item._tagTokens.size * 2 + item._idTokens.size;
    const allToks = new Set(factToks);
    for (const t of item._idTokens) allToks.add(t);
    for (const t of item._tagTokens) allToks.add(t);
    for (const t of item._fileTokens) allToks.add(t);
    item._allTokens = allToks;
  }
  if (Array.isArray(item.vector) && !(item._vec instanceof Float32Array)) {
    item._vec = new Float32Array(item.vector);
  }
}

function buildCorpusStats(entries) {
  const df = new Map();
  let totalLen = 0;
  const count = entries ? entries.length : 0;
  if (!count) {
    return { N: 0, avgDocLen: 1, df: df };
  }
  for (const entry of entries) {
    prepareEntryCacheFields(entry);
    totalLen += entry._docLen || 1;
    if (entry._allTokens) {
      for (const tok of entry._allTokens) {
        df.set(tok, (df.get(tok) || 0) + 1);
      }
    }
  }
  return {
    N: count,
    avgDocLen: Math.max(1, totalLen / count),
    df: df
  };
}

function computeLexicalScore(entry, cleanQuery, queryTokens, stats) {
  prepareEntryCacheFields(entry);
  const lowerQ = cleanQuery.toLowerCase();
  const idLower = String(entry.id || "").toLowerCase();

  let exactBoost = 0;
  if (lowerQ === idLower || entry._idTokens.has(lowerQ)) {
    exactBoost += 0.55;
  } else if (lowerQ.length >= 4 && entry._haystack.includes(lowerQ)) {
    const escaped = lowerQ.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const boundaryRe = new RegExp("(^|[^a-z0-9])" + escaped + "($|[^a-z0-9])");
    exactBoost += boundaryRe.test(entry._haystack) ? 0.22 : 0.14;
  }

  if (!queryTokens.length) {
    return Math.min(0.6, exactBoost);
  }

  const N = Math.max(1, stats ? stats.N : 1);
  const avgDocLen = stats ? stats.avgDocLen : 20;
  const dfMap = stats ? stats.df : null;
  const k1 = 1.2;
  const b = 0.75;
  const docLen = entry._docLen || 10;

  let bm25Raw = 0;
  let maxPossible = 0;
  let matchedTokens = 0;

  for (const qTok of queryTokens) {
    const df = dfMap ? (dfMap.get(qTok) || 0) : 0;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    const maxIdf = Math.log(1 + (N + 0.5) / 0.5);
    maxPossible += Math.max(0.5, idf) * (k1 + 1);

    let weightedTf = 0;
    if (entry._idTokens.has(qTok)) weightedTf += 3.0;
    if (entry._tagTokens.has(qTok)) weightedTf += 2.2;
    if (entry._fileTokens.has(qTok)) weightedTf += 1.2;
    if (entry._factTf.has(qTok)) weightedTf += entry._factTf.get(qTok);

    if (weightedTf === 0 && qTok.length >= 4 && entry._allTokens) {
      for (const cand of entry._allTokens) {
        if (cand.startsWith(qTok) || (qTok.length >= 5 && cand.includes(qTok))) {
          weightedTf += 0.55;
          break;
        }
      }
    }

    if (weightedTf > 0) {
      matchedTokens++;
      const effectiveIdf = df > 0 ? idf : maxIdf * 0.85;
      const tfNorm = (weightedTf * (k1 + 1)) / (weightedTf + k1 * (1 - b + b * (docLen / avgDocLen)));
      bm25Raw += effectiveIdf * tfNorm;
    }
  }

  if (matchedTokens === 0 && exactBoost === 0) return 0;

  const coverage = queryTokens.length > 0 ? matchedTokens / queryTokens.length : 0;
  const normalizedBm25 = maxPossible > 0 ? Math.min(1, bm25Raw / maxPossible) : 0;
  const combined = normalizedBm25 * 0.28 + coverage * 0.12 + exactBoost;
  return Math.min(exactBoost >= 0.5 ? 0.85 : 0.65, combined);
}

async function runSyncVectors(rootDir) {
  ensureMemoryLayout(rootDir);
  const vecFile = path.join(rootDir, "vectors.json");
  const existingMap = new Map();
  let prevCount = 0;

  if (fs.existsSync(vecFile)) {
    try {
      const prev = JSON.parse(fs.readFileSync(vecFile, "utf8"));
      prevCount = Array.isArray(prev) ? prev.length : 0;
      for (const item of prev) {
        if (item && item.id && Array.isArray(item.vector)) {
          existingMap.set(item.id + "::" + (item.fact || ""), item);
          if (!existingMap.has(item.id)) {
            existingMap.set(item.id, item);
          }
        }
      }
    } catch {
      // Rebuild if corrupted
    }
  }

  const parsed = parseTopicEntries(rootDir).concat(parseSessionEntries(rootDir));
  let embeddedCount = 0;
  let reusedCount = 0;
  let metadataChanged = false;

  for (const entry of parsed) {
    const prev = existingMap.get(entry.id + "::" + (entry.fact || "")) || existingMap.get(entry.id);
    if (prev && prev.fact === entry.fact && prev.tags === entry.tags && Array.isArray(prev.vector)) {
      entry.vector = prev.vector;
      reusedCount++;
      if ((prev.project || "global") !== (entry.project || "global") || Boolean(prev.core) !== Boolean(entry.core)) {
        metadataChanged = true;
      } else if (prev._jsonLine) {
        entry._jsonLine = prev._jsonLine;
      }
    } else {
      try {
        entry.vector = await embedText(entry.fact + " " + entry.tags);
        embeddedCount++;
      } catch (embedErr) {
        if (process.env.OPENCODE_MEMORY_SUBPROCESS === "1") throw embedErr;
        await runSubprocessCli(["sync", "--dir", rootDir]);
        cachedMtime = 0;
        const reloaded = loadCachedVectors(rootDir) || [];
        return { total: reloaded.length, embedded: parsed.length - reusedCount, reused: reusedCount, vecFile: vecFile };
      }
    }
    prepareEntryCacheFields(entry);
    serializeEntryLine(entry);
  }

  const changed = embeddedCount > 0 || metadataChanged || parsed.length !== prevCount;
  if (changed || !fs.existsSync(vecFile)) {
    writeVectorsAtomic(vecFile, serializeVectorsJson(parsed));
  }

  cachedEntries = parsed;
  cachedCorpusStats = buildCorpusStats(parsed);
  cachedRootDir = path.resolve(rootDir);
  cachedMtime = fs.existsSync(vecFile) ? fs.statSync(vecFile).mtimeMs : Date.now();
  cachedVersion++;
  cachedTopicSlugs = null;
  cachedTopicsRootDir = "";
  return { total: parsed.length, embedded: embeddedCount, reused: reusedCount, vecFile: vecFile };
}

async function syncVectors(rootDir) {
  return serializeMemoryWrite(rootDir, function () { return syncVectorsUnlocked(rootDir); });
}

async function syncVectorsUnlocked(rootDir) {
  if (activeSyncPromise) {
    try {
      await activeSyncPromise;
    } catch {
      // Proceed with fresh sync
    }
  }
  const p = runSyncVectors(rootDir);
  activeSyncPromise = p;
  try {
    return await p;
  } finally {
    if (activeSyncPromise === p) {
      activeSyncPromise = null;
    }
  }
}

function loadCachedVectors(rootDir) {
  const resolved = path.resolve(rootDir);
  const vecFile = path.join(resolved, "vectors.json");
  let stat;
  try {
    stat = fs.statSync(vecFile);
  } catch {
    return [];
  }
  if (cachedEntries && cachedRootDir === resolved && cachedMtime === stat.mtimeMs) {
    return cachedEntries;
  }
  const parsed = JSON.parse(fs.readFileSync(vecFile, "utf8"));
  for (const item of parsed) {
    prepareEntryCacheFields(item);
    serializeEntryLine(item);
  }
  cachedEntries = parsed;
  cachedCorpusStats = buildCorpusStats(parsed);
  cachedRootDir = resolved;
  cachedMtime = stat.mtimeMs;
  cachedVersion++;
  return cachedEntries;
}

function getCoreMemories(rootDir, project, queryText) {
  const entries = loadCachedVectors(rootDir);
  const rawProj = String(project || "").trim();
  let targetFilter = "global";
  let includeGlobal = true;

  if (rawProj && rawProj.toLowerCase() === "all") {
    targetFilter = "all";
  } else if (isUmbrellaProject(rawProj)) {
    const detected = queryText ? detectProjectsFromText(queryText, entries) : [];
    if (detected.length > 0) {
      targetFilter = detected;
    } else {
      targetFilter = "global";
      includeGlobal = false;
    }
  } else {
    targetFilter = normalizeProjectScope(rawProj);
  }

  return entries.filter(function (e) {
    const isCore = e.core === true || /(?:^|,)\s*core\s*(?:,|$)/i.test(e.tags || "");
    if (!isCore) return false;
    return matchesProjectScope(e.project, targetFilter, includeGlobal);
  });
}

function getTopicSlugs(rootDir) {
  const resolved = path.resolve(rootDir);
  if (cachedTopicSlugs && cachedTopicsRootDir === resolved) return cachedTopicSlugs;
  const topicDir = path.join(resolved, "topics");
  cachedTopicSlugs = fs.existsSync(topicDir)
    ? fs.readdirSync(topicDir)
        .filter(function (f) { return f.endsWith(".md") && f.toLowerCase() !== "readme.md"; })
        .map(function (f) { return f.replace(/\.md$/i, ""); })
    : [];
  cachedTopicsRootDir = resolved;
  return cachedTopicSlugs;
}

function dotProduct(a, b) {
  let sum = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) sum += a[i] * b[i];
  return sum;
}

async function searchMemory(rootDir, query, mode, topN, options) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) return [];
  const limit = Number(topN) || 8;
  const searchMode = mode || "hybrid";
  const opts = options || {};
  const rawProject = String(opts.project || "").trim();
  const includeGlobal = opts.includeGlobal !== false;

  let entries = loadCachedVectors(rootDir);
  if (entries.length === 0) {
    await syncVectors(rootDir);
    entries = loadCachedVectors(rootDir);
  }
  const stats = cachedCorpusStats || buildCorpusStats(entries);

  let effectiveFilter = null;
  let boostTargets = [];
  if (!rawProject || rawProject.toLowerCase() === "all") {
    effectiveFilter = null;
    boostTargets = detectProjectsFromText(cleanQuery, entries);
  } else if (rawProject.toLowerCase() === "global" && !includeGlobal) {
    effectiveFilter = "global";
  } else if (isUmbrellaProject(rawProject)) {
    const detected = detectProjectsFromText(cleanQuery, entries);
    if (detected.length > 0) {
      effectiveFilter = detected;
      boostTargets = detected;
    } else {
      effectiveFilter = null;
    }
  } else {
    const normProj = normalizeProjectScope(rawProject);
    effectiveFilter = normProj;
    boostTargets = [normProj];
  }

  const rawTokens = tokenizeText(cleanQuery);
  const nonStopTokens = rawTokens.filter(function (t) { return !STOPWORDS.has(t); });
  const queryTokens = nonStopTokens.length > 0 ? nonStopTokens : rawTokens;

  let queryVec = null;
  if (searchMode === "semantic" || searchMode === "hybrid") {
    const rawQueryVec = await embedText(cleanQuery);
    queryVec = rawQueryVec instanceof Float32Array ? rawQueryVec : new Float32Array(rawQueryVec);
  }

  const results = [];
  for (const entry of entries) {
    if (opts.coreOnly && !entry.core) {
      continue;
    }
    if (effectiveFilter && !matchesProjectScope(entry.project, effectiveFilter, includeGlobal)) {
      continue;
    }

    let semanticScore = 0;
    if (queryVec && (entry._vec || Array.isArray(entry.vector))) {
      semanticScore = dotProduct(queryVec, entry._vec || entry.vector);
    }

    const lexicalScore = computeLexicalScore(entry, cleanQuery, queryTokens, stats);
    const entryProj = normalizeProjectScope(entry.project);
    const isBoostedProject = entryProj !== "global" && boostTargets.some(function (t) {
      return projectSlugsEquivalent(entryProj, normalizeProjectScope(t));
    });
    const projectBoost = isBoostedProject ? 0.08 : 0;

    const score = searchMode === "grep"
      ? lexicalScore
      : (searchMode === "semantic" ? semanticScore + projectBoost : semanticScore + lexicalScore + projectBoost);

    if (searchMode === "grep" && lexicalScore === 0) continue;
    results.push({ score: score, semanticScore: semanticScore, lexicalScore: lexicalScore, entry: entry });
  }

  results.sort(function (a, b) { return b.score - a.score; });
  return results.slice(0, limit);
}

function nextTopicId(topicText, topicSlug) {
  const normalized = String(topicText || "").replace(/\r\n/g, "\n");
  const re = /- id:\s*([a-z0-9-]+?)-(\d+)\s*$/gm;
  const existingIds = new Set();
  let maxNum = 0;
  let detectedPrefix = topicSlug;
  let m;
  while ((m = re.exec(normalized)) !== null) {
    existingIds.add(m[1] + "-" + m[2]);
    const n = parseInt(m[2], 10);
    if (n > maxNum) {
      maxNum = n;
      detectedPrefix = m[1];
    }
  }
  let nextNum = maxNum + 1;
  let candidate = detectedPrefix + "-" + String(nextNum).padStart(3, "0");
  while (existingIds.has(candidate)) {
    nextNum++;
    candidate = detectedPrefix + "-" + String(nextNum).padStart(3, "0");
  }
  return candidate;
}

function removeTopicBlockFromFile(filePath, targetId) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  const lines = raw.split("\n");
  const out = [];
  let removedBlock = null;
  let i = 0;

  while (i < lines.length) {
    const m = lines[i].match(/^- id:\s*(\S+)\s*$/);
    if (m && m[1].trim() === targetId) {
      const blockLines = [lines[i]];
      i++;
      while (i < lines.length && (/^\s+[a-zA-Z0-9_-]+:/.test(lines[i]) || lines[i].trim() === "")) {
        if (lines[i].trim() === "" && i + 1 < lines.length && !/^\s+[a-zA-Z0-9_-]+:/.test(lines[i + 1])) {
          i++;
          break;
        }
        blockLines.push(lines[i]);
        i++;
      }
      removedBlock = blockLines.join("\n").trim();
      continue;
    }
    out.push(lines[i]);
    i++;
  }

  if (removedBlock !== null) {
    const cleaned = out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
    fs.writeFileSync(filePath, cleaned, "utf8");
    parsedFileCache.delete(filePath);
  }
  return removedBlock;
}

async function deleteMemoryEntry(rootDir, idInput) {
  return serializeMemoryWrite(rootDir, function () {
    const entries = parseTopicEntries(rootDir);
    const ids = new Set();
    for (const entry of entries) {
      if (ids.has(entry.id)) throw new Error("Ambiguous duplicate memory ID: " + entry.id);
      ids.add(entry.id);
    }
    return deleteMemoryEntryUnlocked(rootDir, idInput);
  });
}

async function deleteMemoryEntryUnlocked(rootDir, idInput) {
  if (activeSyncPromise) {
    try {
      await activeSyncPromise;
    } catch {
      // Ignore background sync error
    }
  }
  const rawIds = Array.isArray(idInput)
    ? idInput
    : String(idInput || "").split(",");
  const targetIds = rawIds
    .map(function (s) { return String(s || "").replace(/[\[\]]+/g, "").trim(); })
    .filter(Boolean);

  if (targetIds.length === 0) {
    return { deleted: [], notFound: [], total: loadCachedVectors(rootDir).length };
  }

  const topicDir = path.join(rootDir, "topics");
  const sessionDir = path.join(rootDir, "sessions");
  const prevEntries = loadCachedVectors(rootDir);
  const deleted = [];
  const notFound = [];
  const removedSet = new Set();

  for (const targetId of targetIds) {
    let foundFile = "";
    if (fs.existsSync(topicDir)) {
      const files = fs.readdirSync(topicDir).filter(function (f) { return f.endsWith(".md"); });
      for (const file of files) {
        const fullPath = path.join(topicDir, file);
        const removed = removeTopicBlockFromFile(fullPath, targetId);
        if (removed !== null) {
          foundFile = "topics/" + file;
          break;
        }
      }
    }
    if (!foundFile && targetId.startsWith("session:") && fs.existsSync(sessionDir)) {
      const base = targetId.slice("session:".length) + ".md";
      const fullPath = path.join(sessionDir, base);
      if (fs.existsSync(fullPath)) {
        fs.unlinkSync(fullPath);
        parsedFileCache.delete(fullPath);
        foundFile = "sessions/" + base;
      }
    }
    const matchedEntry = prevEntries.find(function (e) { return e.id === targetId; });
    if (foundFile || matchedEntry) {
      removedSet.add(targetId);
      deleted.push({
        id: targetId,
        file: foundFile || (matchedEntry ? matchedEntry.file : "")
      });
    } else {
      notFound.push(targetId);
    }
  }

  const vecFile = path.join(rootDir, "vectors.json");
  const nextEntries = prevEntries.filter(function (e) { return !removedSet.has(e.id); });

  if (removedSet.size > 0 && (nextEntries.length !== prevEntries.length || fs.existsSync(vecFile))) {
    writeVectorsAtomic(vecFile, serializeVectorsJson(nextEntries));
  }
  cachedEntries = nextEntries;
  cachedCorpusStats = buildCorpusStats(nextEntries);
  cachedRootDir = path.resolve(rootDir);
  cachedMtime = fs.existsSync(vecFile) ? fs.statSync(vecFile).mtimeMs : Date.now();
  cachedVersion++;

  return {
    deleted: deleted,
    notFound: notFound,
    total: nextEntries.length
  };
}

async function storeMemoryFact(rootDir, input) {
  return serializeMemoryWrite(rootDir, function () { return storeMemoryFactUnlocked(rootDir, input); });
}

async function storeMemoryFactUnlocked(rootDir, input) {
  if (activeSyncPromise) {
    try {
      await activeSyncPromise;
    } catch {
      // Ignore background sync error
    }
  }
  parsedFileCache.clear();
  const current = parseTopicEntries(rootDir);
  const validated = validateFactWrite(input, current, normalizeProjectScope);
  const before = auditMemory(rootDir);
  if (before.issues.some(function (issue) { return /^(Empty fact:|Duplicate memory ID:|Duplicate vector ID:|Invalid vectors.json:)/.test(issue); })) throw new Error("Repair source integrity before storing: " + before.issues.join("; "));
  if (validated.duplicate) {
    return Object.assign({}, validated.duplicate, { project: validated.project, core: Boolean(validated.duplicate.core), updated: false, superseded: [], duplicate: true, warnings: [] });
  }
  ensureMemoryLayout(rootDir);
  const rawTopic = String(input.topic || "decisions").toLowerCase().replace(/[^a-z0-9-_]/g, "-");
  const topicDir = path.join(rootDir, "topics");
  const topicFile = path.join(topicDir, rawTopic + ".md");
  const indexFile = path.join(rootDir, "memory.md");

  const rawId = validated.id;
  const supersedesList = validated.supersedes;
  const wasUpdated = current.some(function (entry) { return entry.id === rawId; });
  const supersededIds = supersedesList;
  const changes = new Map();
  const idsToRemove = new Set([rawId].concat(supersedesList).filter(Boolean));
  for (const entry of current) {
    if (!idsToRemove.has(entry.id)) continue;
    const file = path.join(rootDir, entry.file);
    const text = changes.has(file) ? changes.get(file) : fs.readFileSync(file, "utf8");
    const blocks = text.split(/(?=^- id: )/m);
    const next = blocks.filter(function (block) {
      const match = block.match(/^- id:\s*(\S+)/);
      return !match || match[1] !== entry.id;
    }).join("");
    changes.set(file, next);
  }

  let existingText = changes.get(topicFile);
  if (existingText === undefined) {
    existingText = fs.existsSync(topicFile) ? fs.readFileSync(topicFile, "utf8") : "# " + rawTopic.charAt(0).toUpperCase() + rawTopic.slice(1) + "\n";
  }
  if (!fs.existsSync(topicFile) && fs.existsSync(indexFile)) {
    const idxContent = fs.readFileSync(indexFile, "utf8");
    if (!idxContent.includes("topics/" + rawTopic + ".md") && !idxContent.includes("topics\\" + rawTopic + ".md")) {
      changes.set(indexFile, idxContent.trimEnd() + "\n- `topics/" + rawTopic + ".md` - " + rawTopic + " entries\n");
    }
  }

  let idText = existingText;
  let id = rawId || nextTopicId(idText, rawTopic);
  while (!rawId && current.some(function (entry) { return entry.id === id; })) {
    idText += "\n- id: " + id + "\n";
    id = nextTopicId(idText, rawTopic);
  }
  const today = new Date().toISOString().split("T")[0];
  const rawTags = Array.isArray(input.tags)
    ? input.tags.map(function (t) { return String(t).trim(); }).filter(Boolean).join(", ")
    : String(input.tags || rawTopic).trim();
  let tagsList = rawTags.replace(/[\[\]]+/g, "").replace(/[\r\n\s]+/g, " ").trim() || rawTopic;
  if (input.core === false) {
    tagsList = tagsList
      .split(",")
      .map(function (t) { return t.trim(); })
      .filter(function (t) { return t && t.toLowerCase() !== "core"; })
      .join(", ") || rawTopic;
  }
  const cleanFact = String(input.fact || "").replace(/\s+/g, " ").trim();
  const projectScope = normalizeProjectScope(input.project);
  const isCore = input.core === false
    ? false
    : (input.core === true || /(?:^|,)\s*core\s*(?:,|$)/i.test(tagsList));

  const blockLines = [
    "",
    "- id: " + id,
    "  date: " + today,
    "  tags: [" + tagsList + "]"
  ];
  if (projectScope !== "global") {
    blockLines.push("  project: " + projectScope);
  }
  if (isCore) {
    blockLines.push("  core: true");
  }
  blockLines.push("  fact: " + cleanFact, "");

  const vec = await embedText(cleanFact + " " + tagsList);
  const warnings = placementWarnings(cleanFact, current.filter(function (entry) { return !idsToRemove.has(entry.id); }), readInstructionSources(rootDir));
  const vecFile = path.join(rootDir, "vectors.json");
  const removeVecIds = new Set([id].concat(supersedesList));
  const entries = loadCachedVectors(rootDir).filter(function (e) {
    return !removeVecIds.has(e.id);
  });
  for (const entry of entries) {
    if (normalizeProjectScope(entry.project) !== projectScope || !entry.vector) continue;
    if (dotProduct(vec, entry._vec || entry.vector) >= 0.9) {
      warnings.push("Semantic overlap: " + entry.file + "#" + entry.id + ". Review keep/update/relocate/skip; no automatic merge.");
      if (warnings.length >= 8) break;
    }
  }
  const newEntry = {
    id: id,
    date: today,
    file: "topics/" + rawTopic + ".md",
    tags: tagsList,
    fact: cleanFact,
    vector: vec
  };
  if (projectScope !== "global") newEntry.project = projectScope;
  if (isCore) newEntry.core = true;
  prepareEntryCacheFields(newEntry);
  serializeEntryLine(newEntry);
  entries.push(newEntry);
  const lineEnding = existingText.includes("\r\n") ? "\r\n" : "\n";
  changes.set(topicFile, existingText.trimEnd() + lineEnding + blockLines.join(lineEnding));
  changes.set(vecFile, serializeVectorsJson(entries));
  commitMemoryFiles(changes);
  for (const file of changes.keys()) parsedFileCache.delete(file);
  cachedEntries = entries;
  cachedCorpusStats = buildCorpusStats(entries);
  cachedRootDir = path.resolve(rootDir);
  cachedMtime = fs.statSync(vecFile).mtimeMs;
  cachedVersion++;
  cachedTopicSlugs = null;
  cachedTopicsRootDir = "";

  return Object.assign({}, newEntry, {
    project: projectScope,
    core: isCore,
    updated: wasUpdated,
    superseded: supersededIds,
    duplicate: false,
    warnings: warnings
  });
}

async function maintainMemory(rootDir, options) {
  const opts = options || {};
  ensureMemoryLayout(rootDir);
  const sessionDir = path.join(rootDir, "sessions");
  const idsToDelete = [];

  if (fs.existsSync(sessionDir)) {
    const files = fs.readdirSync(sessionDir).filter(function (f) {
      return f.endsWith(".md") && f.toLowerCase() !== "readme.md";
    });
    for (const file of files) {
      const fullPath = path.join(sessionDir, file);
      try {
        const raw = fs.readFileSync(fullPath, "utf8");
        if (
          raw.includes("# Auto Compaction Checkpoint (") &&
          raw.includes("Automatic checkpoint captured at session compaction.")
        ) {
          idsToDelete.push("session:" + file.replace(/\.md$/, ""));
        }
      } catch {
        // ignore read error
      }
    }
  }

  const topics = parseTopicEntries(rootDir);
  const seenByProjectFact = new Map();
  for (const entry of topics) {
    if (opts.pruneImportedRules && /\bimported\b/i.test(entry.tags || "")) {
      idsToDelete.push(entry.id);
      continue;
    }
    const normFact = String(entry.fact || "").toLowerCase().replace(/\s+/g, " ").trim();
    const normProj = normalizeProjectScope(entry.project || "global");
    const dedupKey = normProj + "::" + normFact;
    if (seenByProjectFact.has(dedupKey)) {
      idsToDelete.push(seenByProjectFact.get(dedupKey));
    }
    seenByProjectFact.set(dedupKey, entry.id);
  }

  let deletedCount = 0;
  if (idsToDelete.length > 0) {
    const delRes = await deleteMemoryEntry(rootDir, idsToDelete);
    deletedCount = delRes.deleted.length;
  }

  const syncResult = await syncVectors(rootDir);
  const stampFile = path.join(rootDir, ".last-maintain");
  try {
    fs.writeFileSync(stampFile, new Date().toISOString() + "\n", "utf8");
  } catch {
    // ignore stamp write error
  }

  return {
    deletedCount: deletedCount,
    deletedIds: idsToDelete,
    total: syncResult.total,
    embedded: syncResult.embedded,
    reused: syncResult.reused
  };
}

async function storeSessionCheckpoint(rootDir, input) {
  ensureMemoryLayout(rootDir);
  const sessionDir = path.join(rootDir, "sessions");
  const today = new Date().toISOString().split("T")[0];
  const slug = String(input.slug || "session").toLowerCase().replace(/[^a-z0-9-_]/g, "-");
  const prefix = today + "_" + slug + "-";

  const existingNums = fs.readdirSync(sessionDir)
    .filter(function (f) { return f.startsWith(prefix) && f.endsWith(".md"); })
    .map(function (f) {
      const m = f.match(/-(\d+)\.md$/);
      return m ? parseInt(m[1], 10) : 0;
    });
  const nextNum = existingNums.length > 0 ? Math.max.apply(null, existingNums) + 1 : 1;
  const numStr = String(nextNum).padStart(2, "0");
  const filename = prefix + numStr + ".md";
  const filepath = path.join(sessionDir, filename);

  const title = String(input.title || slug).trim();
  const pct = input.contextPct !== undefined ? String(input.contextPct) + "% used at checkpoint" : "auto";
  const project = String(input.project || "global").trim();
  const summary = String(input.summary || "").trim();

  const md = [
    "# " + title,
    "",
    "**Date**: " + today,
    "**Checkpoint**: " + numStr,
    "**Context**: " + pct,
    "**Project**: " + project,
    "",
    summary,
    ""
  ].join("\n");

  fs.writeFileSync(filepath, md, "utf8");

  const stateFile = path.join(rootDir, ".session-state");
  fs.writeFileSync(stateFile, "slug=" + slug + "\nlast_checkpoint_pct=" + (Number(input.contextPct) || 0) + "\n", "utf8");

  await syncVectors(rootDir);
  return { filename: filename, filepath: filepath, checkpoint: numStr };
}

function resolveDbPath(customPath) {
  if (customPath) {
    const resolved = customPath.startsWith("~")
      ? path.join(os.homedir(), customPath.slice(1))
      : path.resolve(customPath);
    if (fs.existsSync(resolved)) return resolved;
  }
  if (process.env.OPENCODE_DB_PATH && fs.existsSync(process.env.OPENCODE_DB_PATH)) {
    return path.resolve(process.env.OPENCODE_DB_PATH);
  }
  const home = os.homedir();
  const candidates = [];
  if (process.env.XDG_DATA_HOME) {
    candidates.push(path.join(process.env.XDG_DATA_HOME, cliName, cliName + ".db"));
  }
  candidates.push(path.join(home, ".local", "share", cliName, cliName + ".db"));
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, cliName, cliName + ".db"));
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return candidates[0];
}

async function openReadOnlySqlite(dbPath) {
  const isBun = typeof globalThis.Bun !== "undefined";
  async function openBun() {
    const mod = await import("bun:sqlite");
    let db;
    try {
      db = new mod.Database(dbPath, { readonly: true });
    } catch {
      db = new mod.Database(dbPath);
    }
    return {
      all: function (sql) {
        const params = Array.prototype.slice.call(arguments, 1);
        return db.query(sql).all.apply(db.query(sql), params);
      },
      close: function () { db.close(); }
    };
  }
  async function openNode() {
    const mod = await import("node:sqlite");
    let db;
    try {
      db = new mod.DatabaseSync(dbPath, { readOnly: true });
    } catch {
      db = new mod.DatabaseSync(dbPath);
    }
    return {
      all: function (sql) {
        const params = Array.prototype.slice.call(arguments, 1);
        return db.prepare(sql).all.apply(db.prepare(sql), params);
      },
      close: function () { db.close(); }
    };
  }
  if (isBun) {
    try {
      return await openBun();
    } catch {
      return await openNode();
    }
  }
  try {
    return await openNode();
  } catch {
    return await openBun();
  }
}

function classifyRuleTopic(heading, text) {
  const h = String(heading || "").toLowerCase();
  const t = String(text || "").toLowerCase();
  if (/(environment|url|xampp|apache|localhost|port|path|workspace|server|database|sqlite|directory|folder)/i.test(h)) {
    return "environment";
  }
  if (/(style|format|output|code|css|js|javascript|html|php|python|sql|naming|indent|comment|preference)/i.test(h)) {
    return "preferences";
  }
  if (/(mentor|persona|confirm|delete|deletion|boundary|shell|accuracy|outbound|untrusted|protocol|behavior|backup|screenshot|verify|playwright)/i.test(h)) {
    return "agent-behavior";
  }
  if (/(decision|architecture|schema|stack|plugin)/i.test(h)) {
    return "decisions";
  }
  if (/\b(never|always|must not|do not|ask first|before editing)\b/i.test(t)) {
    return "agent-behavior";
  }
  if (/\b(localhost|http:\/\/|c:\\|\/users\/|port \d+|xampp|apache)\b/i.test(t)) {
    return "environment";
  }
  return "preferences";
}

function parseAgentsMarkdownRules(filePath, projectScope, visited) {
  const seenFiles = visited || new Set();
  if (!filePath || !fs.existsSync(filePath)) return [];
  const resolved = path.resolve(filePath);
  if (seenFiles.has(resolved)) return [];
  seenFiles.add(resolved);

  const raw = fs.readFileSync(resolved, "utf8").replace(/\r\n/g, "\n");
  const lines = raw.split("\n");
  const rules = [];

  for (const line of lines) {
    const importMatch = line.trim().match(/^@([a-zA-Z]:[^\s]+|~\/[^\s]+|\/[^\s]+)$/);
    if (importMatch) {
      const targetRaw = importMatch[1];
      const targetPath = targetRaw.startsWith("~")
        ? path.join(os.homedir(), targetRaw.slice(1))
        : path.resolve(path.dirname(resolved), targetRaw);
      if (fs.existsSync(targetPath)) {
        const imported = parseAgentsMarkdownRules(targetPath, projectScope, seenFiles);
        for (const r of imported) rules.push(r);
      }
    }
  }

  let currentHeading = "";
  let currentSubHeading = "";
  let inCodeBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;

    const h2 = trimmed.match(/^##\s+(.+)$/);
    if (h2) {
      currentHeading = h2[1].replace(/[*_`]/g, "").trim();
      currentSubHeading = "";
      continue;
    }
    const h3 = trimmed.match(/^###\s+(.+)$/);
    if (h3) {
      currentSubHeading = h3[1].replace(/[*_`]/g, "").trim();
      continue;
    }
    const boldHeader = trimmed.match(/^\*\*([^*]+?)(?::)?\*\*\s*$/);
    if (boldHeader) {
      currentSubHeading = boldHeader[1].trim();
      continue;
    }

    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    if (!bullet) continue;
    let body = bullet[1].trim();
    while (i + 1 < lines.length && /^\s{2,}[^-*\s]/.test(lines[i + 1]) && !lines[i + 1].trim().startsWith("```")) {
      i++;
      body += " " + lines[i].trim();
    }

    const cleanBody = body.replace(/\s+/g, " ").trim();
    if (cleanBody.length < 24 || cleanBody.length > 550) continue;
    if (/^`topics\/|^`sessions\//.test(cleanBody)) continue;

    let leadLabel = "";
    const leadMatch = cleanBody.match(/^\*\*([^*]{2,40}?)\*\*[:\s-]*(.+)$/);
    let factText = cleanBody;
    if (leadMatch) {
      leadLabel = leadMatch[1].replace(/:$/, "").trim();
      factText = (leadLabel + ": " + leadMatch[2].trim()).replace(/\*\*/g, "");
    } else {
      factText = cleanBody.replace(/\*\*/g, "");
    }

    const sectionContext = [currentHeading, currentSubHeading].filter(Boolean).join(" / ");
    const topic = classifyRuleTopic(sectionContext + " " + leadLabel, factText);
    const tagTokens = tokenizeText(sectionContext + " " + leadLabel)
      .filter(function (t) { return !STOPWORDS.has(t) && t.length >= 3; })
      .slice(0, 5);
    if (tagTokens.indexOf("imported") === -1) tagTokens.push("imported");
    const tags = Array.from(new Set(tagTokens)).join(", ") || topic;

    const fullFact = currentSubHeading && !factText.toLowerCase().startsWith(currentSubHeading.toLowerCase())
      ? currentSubHeading + ": " + factText
      : factText;

    rules.push({
      topic: topic,
      tags: tags,
      fact: fullFact,
      project: projectScope || "global",
      sourceFile: resolved
    });
  }

  return rules;
}

async function appendTopicFactBatch(rootDir, items) {
  if (!Array.isArray(items) || items.length === 0) return { added: [], skipped: 0 };
  const added = [];
  let skipped = 0;
  for (const item of items) {
    const saved = await storeMemoryFact(rootDir, item);
    if (saved.duplicate) skipped++;
    else added.push(saved);
  }
  return { added: added, skipped: skipped };
}

function getImportedSessionIds(rootDir) {
  const sessionDir = path.join(rootDir, "sessions");
  const importedIds = new Set();
  if (!fs.existsSync(sessionDir)) return importedIds;
  const files = fs.readdirSync(sessionDir).filter(function (f) { return f.endsWith(".md") && f.toLowerCase() !== "readme.md"; });
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(sessionDir, file), "utf8");
      const m = raw.match(/^\*\*Session ID\*\*:\s*(\S+)\s*$/m);
      if (m && m[1]) importedIds.add(m[1].trim());
    } catch {
      // ignore unreadable file
    }
  }
  return importedIds;
}

function writeImportedSessionFile(rootDir, sessionData) {
  ensureMemoryLayout(rootDir);
  const sessionDir = path.join(rootDir, "sessions");
  const dateStr = sessionData.date || new Date().toISOString().split("T")[0];
  const rawSlug = String(sessionData.slug || sessionData.title || "session")
    .toLowerCase()
    .replace(/[^a-z0-9\s-_]/g, "")
    .trim()
    .split(/[\s-_]+/)
    .filter(function (w) { return w && !STOPWORDS.has(w); })
    .slice(0, 4)
    .join("-") || "session";
  const prefix = dateStr + "_" + rawSlug + "-";

  const existingNums = fs.readdirSync(sessionDir)
    .filter(function (f) { return f.startsWith(prefix) && f.endsWith(".md"); })
    .map(function (f) {
      const m = f.match(/-(\d+)\.md$/);
      return m ? parseInt(m[1], 10) : 0;
    });
  const nextNum = existingNums.length > 0 ? Math.max.apply(null, existingNums) + 1 : 1;
  const numStr = String(nextNum).padStart(2, "0");
  const filename = prefix + numStr + ".md";
  const filepath = path.join(sessionDir, filename);

  const md = [
    "# " + String(sessionData.title || rawSlug).trim(),
    "",
    "**Date**: " + dateStr,
    "**Checkpoint**: " + numStr,
    "**Context**: imported from opencode.db",
    "**Project**: " + (sessionData.project || "global"),
    "**Session ID**: " + sessionData.sessionId,
    "",
    sessionData.summary,
    ""
  ].join("\n");

  fs.writeFileSync(filepath, md, "utf8");
  parsedFileCache.delete(filepath);
  return { filename: filename, filepath: filepath, sessionId: sessionData.sessionId };
}

async function importFromOpenCodeDb(rootDir, options) {
  const opts = options || {};
  const dbPath = resolveDbPath(opts.dbPath);
  const maxSessions = Number(opts.limit) || 40;
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { dbPath: dbPath || "", imported: [], skipped: 0 };
  }

  const existingSessionIds = getImportedSessionIds(rootDir);
  let db;
  try {
    db = await openReadOnlySqlite(dbPath);
  } catch {
    return { dbPath: dbPath, imported: [], skipped: 0 };
  }

  const imported = [];
  let skipped = 0;

  try {
    const tables = new Set(
      db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(function (r) { return String(r.name || ""); })
    );

    const candidates = [];

    if (tables.has("session_v2") && tables.has("session_message")) {
      const v2Cols = new Set(
        db.all("PRAGMA table_info(session_v2)").map(function (c) { return String(c.name || ""); })
      );
      const dirExpr = v2Cols.has("directory")
        ? "directory"
        : (v2Cols.has("workspace_directory") ? "COALESCE(workspace_directory, root_directory, '')" : "''");
      const whereClause = v2Cols.has("time_archived") ? "WHERE time_archived IS NULL" : "";
      const rows = db.all(
        "SELECT id, title, " + dirExpr + " AS directory, time_created, time_updated FROM session_v2 " +
        whereClause + " ORDER BY time_updated DESC LIMIT " + Math.max(100, maxSessions * 3)
      );

      for (const row of rows) {
        const sid = String(row.id || "");
        if (!sid) continue;
        if (existingSessionIds.has(sid)) {
          skipped++;
          continue;
        }
        const msgs = db.all(
          "SELECT type, time_created, data FROM session_message WHERE session_id = ? ORDER BY time_created ASC LIMIT 120",
          sid
        );
        if (!msgs || msgs.length < 2) continue;

        let firstUser = "";
        let lastUser = "";
        let lastAssistant = "";
        const compressSummaries = [];

        for (const m of msgs) {
          let parsed;
          try {
            parsed = JSON.parse(String(m.data || ""));
          } catch {
            continue;
          }
          const t = String(m.type || parsed.type || "");
          if (t === "user" && typeof parsed.text === "string" && parsed.text.trim()) {
            const txt = parsed.text.trim();
            if (!firstUser) firstUser = txt;
            lastUser = txt;
          } else if (t === "assistant" && Array.isArray(parsed.content)) {
            for (const part of parsed.content) {
              if (!part || typeof part !== "object") continue;
              if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
                lastAssistant = part.text.trim();
              } else if (part.type === "tool" && part.name === "compress" && part.state && part.state.input) {
                const inp = part.state.input;
                if (Array.isArray(inp.content)) {
                  for (const c of inp.content) {
                    if (c && typeof c.summary === "string" && c.summary.trim()) {
                      compressSummaries.push(c.summary.trim());
                    }
                  }
                }
              }
            }
          } else if ((t === "compaction" || t === "summary") && typeof parsed.text === "string" && parsed.text.trim()) {
            compressSummaries.push(parsed.text.trim());
          }
        }

        if (!compressSummaries.length && (!firstUser || !lastAssistant || (firstUser.length + lastAssistant.length) < 120)) {
          continue;
        }
        const rawTitle = String(row.title || "").trim();
        const isGenericTitle = !rawTitle || /^(\(untitled|new session|greeting|hi|hello|test)/i.test(rawTitle);
        if (isGenericTitle && !compressSummaries.length && msgs.length < 4) {
          continue;
        }

        const ts = Number(row.time_updated || row.time_created || Date.now());
        const dateStr = new Date(ts > 1e11 ? ts : ts * 1000).toISOString().split("T")[0];
        const title = (!isGenericTitle ? rawTitle : firstUser.split("\n")[0].slice(0, 72)).trim() || "Imported Session";
        const bodyParts = [];
        if (compressSummaries.length > 0) {
          bodyParts.push("## What was built/fixed/decided\n\n" + compressSummaries.join("\n\n").slice(0, 1800));
        } else {
          bodyParts.push("## What was built/fixed/decided\n\n" + firstUser.replace(/\s+/g, " ").slice(0, 500));
        }
        if (lastAssistant) {
          bodyParts.push("## Outcome\n\n" + lastAssistant.replace(/\s+/g, " ").slice(0, 900));
        }
        if (lastUser && lastUser !== firstUser) {
          bodyParts.push("## Key decisions\n\nFollow-up focus: " + lastUser.replace(/\s+/g, " ").slice(0, 350));
        }

        candidates.push({
          sessionId: sid,
          title: title,
          date: dateStr,
          project: row.directory ? normalizeProjectScope(String(row.directory)) : "global",
          summary: bodyParts.join("\n\n"),
          hasCompaction: compressSummaries.length > 0
        });
        if (candidates.length >= maxSessions) break;
      }
    }

    if (candidates.length < maxSessions && tables.has("session") && tables.has("message") && tables.has("part")) {
      const v1Rows = db.all(
        "SELECT id, title, directory, time_created, time_updated FROM session ORDER BY time_updated DESC LIMIT " +
        Math.max(100, maxSessions * 3)
      );
      for (const row of v1Rows) {
        const sid = String(row.id || "");
        if (!sid) continue;
        if (existingSessionIds.has(sid) || candidates.some(function (c) { return c.sessionId === sid; })) {
          skipped++;
          continue;
        }
        const parts = db.all(
          "SELECT p.data AS part_data, json_extract(m.data, '$.role') AS role FROM part p JOIN message m ON m.id = p.message_id WHERE p.session_id = ? ORDER BY p.time_created ASC LIMIT 120",
          sid
        );
        if (!parts || parts.length < 2) continue;

        let firstUser = "";
        let lastAssistant = "";
        const compressSummaries = [];
        for (const p of parts) {
          let parsed;
          try {
            parsed = JSON.parse(String(p.part_data || ""));
          } catch {
            continue;
          }
          if (parsed.type === "text" && typeof parsed.text === "string" && parsed.text.trim()) {
            if (p.role === "user") {
              if (!firstUser) firstUser = parsed.text.trim();
            } else {
              lastAssistant = parsed.text.trim();
            }
          } else if ((parsed.type === "compaction" || parsed.type === "summary") && typeof parsed.text === "string") {
            compressSummaries.push(parsed.text.trim());
          }
        }

        if (!compressSummaries.length && (!firstUser || !lastAssistant || (firstUser.length + lastAssistant.length) < 120)) {
          continue;
        }
        const ts = Number(row.time_updated || row.time_created || Date.now());
        const dateStr = new Date(ts > 1e11 ? ts : ts * 1000).toISOString().split("T")[0];
        const rawTitle = String(row.title || "").trim();
        const title = (rawTitle && !/^(\(untitled|new session)/i.test(rawTitle) ? rawTitle : firstUser.split("\n")[0].slice(0, 72)).trim() || "Imported Session";
        const bodyParts = [
          "## What was built/fixed/decided\n\n" + (compressSummaries.length > 0 ? compressSummaries.join("\n\n").slice(0, 1800) : firstUser.replace(/\s+/g, " ").slice(0, 500))
        ];
        if (lastAssistant) {
          bodyParts.push("## Outcome\n\n" + lastAssistant.replace(/\s+/g, " ").slice(0, 900));
        }

        candidates.push({
          sessionId: sid,
          title: title,
          date: dateStr,
          project: row.directory ? normalizeProjectScope(String(row.directory)) : "global",
          summary: bodyParts.join("\n\n"),
          hasCompaction: compressSummaries.length > 0
        });
        if (candidates.length >= maxSessions) break;
      }
    }

    for (const cand of candidates.slice(0, maxSessions)) {
      const saved = writeImportedSessionFile(rootDir, cand);
      existingSessionIds.add(cand.sessionId);
      imported.push(saved);
    }
  } finally {
    try {
      db.close();
    } catch {
      // ignore close error
    }
  }

  return { dbPath: dbPath, imported: imported, skipped: skipped };
}

async function importExistingMemory(rootDir, options) {
  const opts = options || {};
  ensureMemoryLayout(rootDir);

  const candidateAgentsFiles = [];
  if (Array.isArray(opts.agentsFiles) && opts.agentsFiles.length > 0) {
    for (const f of opts.agentsFiles) {
      if (f) candidateAgentsFiles.push({ path: f, project: opts.project || "global" });
    }
  } else if (typeof opts.agentsFiles === "string" && opts.agentsFiles.trim()) {
    candidateAgentsFiles.push({ path: opts.agentsFiles.trim(), project: opts.project || "global" });
  } else if (opts.includeAgents !== false) {
    const home = os.homedir();
    const configDir = resolveConfigDir(opts.configDir);
    candidateAgentsFiles.push({ path: path.join(configDir, "AGENTS.md"), project: "global" });
    candidateAgentsFiles.push({ path: path.join(home, ".claude", "CLAUDE.md"), project: "global" });
    const projDir = opts.projectDir || process.cwd();
    if (projDir) {
      const projAgents = path.join(path.resolve(projDir), "AGENTS.md");
      const projScope = isUmbrellaProject(projDir) ? "global" : normalizeProjectScope(projDir);
      candidateAgentsFiles.push({ path: projAgents, project: projScope });
    }
  }

  const visitedFiles = new Set();
  const parsedRules = [];
  const agentsSources = [];
  for (const item of candidateAgentsFiles) {
    const resolved = item.path.startsWith("~")
      ? path.join(os.homedir(), item.path.slice(1))
      : path.resolve(item.path);
    if (!fs.existsSync(resolved)) continue;
    const beforeCount = parsedRules.length;
    const extracted = parseAgentsMarkdownRules(resolved, item.project, visitedFiles);
    for (const r of extracted) parsedRules.push(r);
    if (parsedRules.length > beforeCount) {
      agentsSources.push(resolved);
    }
  }

  const factsResult = await appendTopicFactBatch(rootDir, parsedRules);
  const sessionsResult = opts.includeSessions === false
    ? { dbPath: "", imported: [], skipped: 0 }
    : await importFromOpenCodeDb(rootDir, { dbPath: opts.dbPath, limit: opts.limit });

  const syncResult = opts.skipSync
    ? { total: 0, embedded: 0, reused: 0, vecFile: path.join(rootDir, "vectors.json") }
    : await syncVectors(rootDir);

  return {
    importedFacts: factsResult.added,
    skippedFacts: factsResult.skipped,
    importedSessions: sessionsResult.imported,
    skippedSessions: sessionsResult.skipped,
    agentsSources: agentsSources,
    dbPath: sessionsResult.dbPath,
    syncResult: syncResult
  };
}

function extractUserMessageText(msg) {
  if (!msg || msg.role !== "user") return "";
  if (typeof msg.content === "string") return msg.content;
  if (typeof msg.text === "string") return msg.text;
  if (Array.isArray(msg.content)) {
    const textParts = msg.content
      .filter(function (p) { return p && (p.type === "text" || typeof p.text === "string"); })
      .map(function (p) { return p.text || ""; });
    if (textParts.length > 0) return textParts.join(" ");
  }
  if (Array.isArray(msg.parts)) {
    const textParts = msg.parts
      .filter(function (p) { return p && p.type === "text"; })
      .map(function (p) { return p.text || ""; });
    if (textParts.length > 0) return textParts.join(" ");
  }
  return "";
}

function extractFirstUserText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = 0; i < messages.length; i++) {
    const text = extractUserMessageText(messages[i]);
    if (text) return text;
  }
  return "";
}

function extractLastUserText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = extractUserMessageText(messages[i]);
    if (text) return text;
  }
  return "";
}

function isSafeSubPath(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function isSafeRegexPattern(pattern) {
  if (!pattern || pattern.length > 256) return false;
  if (/(\([^()]*[+*?][^()]*\))\s*[+*?{]/.test(pattern)) return false;
  return true;
}

function readSessionMarkdown(rootDir, relFile) {
  try {
    const cleanRel = String(relFile || "").replace(/\\/g, "/");
    if (!cleanRel.startsWith("sessions/")) return "";
    const fullPath = path.resolve(rootDir, cleanRel);
    if (!isSafeSubPath(rootDir, fullPath)) return "";
    if (fs.existsSync(fullPath)) {
      return fs.readFileSync(fullPath, "utf8").replace(/\r\n/g, "\n").trim();
    }
  } catch {
    // ignore read error
  }
  return "";
}

function parseInlineMemoryFilters(rawQ, tFilter, topFilter, mFilter, projFilter, coreOnlyFlag) {
  let effType = tFilter || "all";
  let effTopic = topFilter || "all";
  let effMode = mFilter || "hybrid";
  let effProject = projFilter || "all";
  let effCoreOnly = Boolean(coreOnlyFlag) || effType === "core";
  const tokens = String(rawQ || "").trim().split(/\s+/).filter(Boolean);
  const cleanTokens = [];

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower === "type:topics" || lower === "type:facts" || lower === "in:topics") {
      effType = "topics";
    } else if (lower === "type:sessions" || lower === "in:sessions") {
      effType = "sessions";
    } else if (lower === "type:core" || lower === "in:core") {
      effType = "core";
      effCoreOnly = true;
    } else if (lower === "type:all") {
      effType = "all";
    } else if (lower === "core:true" || lower === "is:core") {
      effCoreOnly = true;
    } else if (lower.startsWith("project:")) {
      const val = lower.slice(8).trim();
      if (val) effProject = val;
    } else if (lower.startsWith("topic:")) {
      const val = lower.slice(6).trim();
      if (val) effTopic = val;
    } else if (lower.startsWith("re:") && tok.length > 3) {
      effMode = "regex";
      cleanTokens.push(tok.slice(3));
    } else {
      cleanTokens.push(tok);
    }
  }

  return {
    cleanQ: cleanTokens.join(" ").trim(),
    effType: effType,
    effTopic: effTopic,
    effMode: effMode,
    effProject: effProject,
    effCoreOnly: effCoreOnly,
  };
}

function sanitizeRpcEntry(entry) {
  const out = {
    id: String(entry.id || ""),
    date: String(entry.date || ""),
    file: String(entry.file || ""),
    tags: String(entry.tags || ""),
    fact: String(entry.fact || ""),
  };
  if (entry.project) out.project = String(entry.project);
  if (entry.core) out.core = true;
  return out;
}

async function executeMemoryQuery(rootDir, input) {
  const opts = input || {};
  const entries = loadCachedVectors(rootDir) || [];
  const limit = Math.max(1, Math.min(200, Number(opts.limit) || 100));
  const parsed = parseInlineMemoryFilters(
    opts.query || "",
    opts.typeFilter || "all",
    opts.topicFilter || "all",
    opts.mode || "hybrid",
    opts.projectFilter || "all",
    opts.coreOnly
  );
  const q = parsed.cleanQ;
  const effType = parsed.effType;
  const effTopic = parsed.effTopic;
  const effMode = parsed.effMode;
  const effProject = parsed.effProject;
  const effCoreOnly = parsed.effCoreOnly;

  let coreCount = 0;
  let topicsCount = 0;
  let sessionsCount = 0;
  const projectSet = new Set(["global"]);

  for (const e of entries) {
    if (e.core) coreCount++;
    if (String(e.file || "").startsWith("topics/")) topicsCount++;
    if (String(e.file || "").startsWith("sessions/")) sessionsCount++;
    if (e.project && e.project !== "global") projectSet.add(String(e.project));
  }

  const matchesSubset = function (e) {
    if (effType === "core" && !e.core) return false;
    if (effType === "topics" && !String(e.file || "").startsWith("topics/")) return false;
    if (effType === "sessions" && !String(e.file || "").startsWith("sessions/")) return false;
    if (effTopic !== "all" && e.file !== "topics/" + effTopic + ".md") return false;
    if (effCoreOnly && !e.core) return false;
    if (effProject !== "all" && !matchesProjectScope(e.project, effProject, false)) return false;
    return true;
  };

  const subset = entries.filter(matchesSubset);
  let hits = [];

  if (!q) {
    const topicPart = subset.filter(function (e) { return !String(e.file || "").startsWith("sessions/"); }).reverse();
    const sessionPart = subset.filter(function (e) { return String(e.file || "").startsWith("sessions/"); }).reverse();
    hits = topicPart
      .concat(sessionPart)
      .slice(0, limit)
      .map(function (e) {
        return { score: 1, semanticScore: 0, entry: sanitizeRpcEntry(e) };
      });
  } else if (effMode === "regex" || (q.startsWith("/") && q.lastIndexOf("/") > 0)) {
    try {
      const lastSlash = q.startsWith("/") ? q.lastIndexOf("/") : -1;
      const pattern = lastSlash > 0 ? q.slice(1, lastSlash) : q;
      if (isSafeRegexPattern(pattern)) {
        const flags = lastSlash > 0 ? q.slice(lastSlash + 1) || "i" : "i";
        const re = new RegExp(pattern, flags);
        hits = subset
          .filter(function (e) {
            re.lastIndex = 0;
            return re.test(e._haystack || (e.id + " " + e.tags + " " + e.fact + " " + e.file));
          })
          .slice(0, limit)
          .map(function (e) {
            return { score: 1, semanticScore: 0, entry: sanitizeRpcEntry(e) };
          });
      }
    } catch {
      hits = [];
    }
  } else {
    const lowerQ = q.toLowerCase();
    const words = lowerQ.split(/\s+/).filter(function (w) { return w.length >= 2; });
    const lexicalHits = [];
    for (const e of subset) {
      const hay = e._haystack || (e.id + " " + e.tags + " " + e.fact + " " + e.file).toLowerCase();
      let lex = 0;
      if (hay.includes(lowerQ)) {
        lex = 0.9;
      } else if (words.length > 0) {
        let matched = 0;
        for (const w of words) {
          if (hay.includes(w)) matched++;
        }
        if (matched > 0) lex = (matched / words.length) * 0.75;
      }
      if (lex > 0) {
        lexicalHits.push({ score: lex, semanticScore: 0, entry: sanitizeRpcEntry(e) });
      }
    }
    lexicalHits.sort(function (a, b) { return b.score - a.score; });

    if (effMode === "hybrid" && q.length >= 2) {
      try {
        const semHits = await searchMemory(rootDir, q, "hybrid", limit, {
          project: effProject,
          includeGlobal: effProject === "all",
          coreOnly: effCoreOnly,
        });
        const filteredSem = semHits
          .filter(function (h) {
            return matchesSubset(h.entry) && h.score >= 0.22;
          })
          .slice(0, limit)
          .map(function (h) {
            return {
              score: Number(h.score || 0),
              semanticScore: Number(h.semanticScore || 0),
              entry: sanitizeRpcEntry(h.entry),
            };
          });
        hits = filteredSem.length > 0 ? filteredSem : lexicalHits.slice(0, limit);
      } catch {
        hits = lexicalHits.slice(0, limit);
      }
    } else {
      hits = lexicalHits.slice(0, limit);
    }
  }

  return JSON.parse(
    JSON.stringify({
      rootDir: rootDir,
      totalEntries: entries.length,
      coreCount: coreCount,
      topicsCount: topicsCount,
      sessionsCount: sessionsCount,
      topics: getTopicSlugs(rootDir) || [],
      projects: Array.from(projectSet),
      hits: hits,
    })
  );
}

function createPluginDefinition() {
  return {
    id: "opencode-local-memory",
    async setup(ctx) {
      const options = (ctx && ctx.options) || {};
      if (options.umbrellaDirs) registerUmbrellaDirs(options.umbrellaDirs);
      const rootDir = resolveMemoryDir(options.directory);
      configureIntegrity(rootDir, { ruleFiles: options.ruleFiles || [], skillDirectories: options.skillDirectories });
      const minScore = Number(options.minScore || 0.38);
      const topK = Number(options.topK || 6);
      const defaultProject = (ctx && ctx.location && ctx.location.directory)
        ? ctx.location.directory
        : (options.project || "global");

      loadCachedVectors(rootDir);
      syncVectors(rootDir).catch(function (err) {
        console.error("local-memory sync error:", err);
      });

      const registrations = [];

      if (ctx && ctx.tool && typeof ctx.tool.hook === "function") {
        const integrityReg = await ctx.tool.hook("execute.after", async function (event) {
          if (event.status !== "completed" || !/(?:^|[._-])(write|edit|patch|apply_patch|shell|bash|powershell)$/.test(event.tool)) return;
          const result = auditMemory(rootDir);
          if (!result.ok && typeof event.result.content === "string") {
            event.result.content += "\nMemory integrity warning (no repair performed):\n" + result.issues.slice(0, 10).join("\n") + "\nRun opencode-local-memory audit for the full report.";
          }
        });
        if (integrityReg) registrations.push(integrityReg);
      }

      if (ctx && ctx.rpc && typeof ctx.rpc.register === "function") {
        const rpcReg = await ctx.rpc.register(MemoryRpc, {
          async query(input) {
            return executeMemoryQuery(rootDir, input);
          },
          async store(input) {
            const saved = await storeMemoryFact(rootDir, input);
            return JSON.parse(
              JSON.stringify({
                entry: {
                  id: String(saved.id || ""),
                  date: String(saved.date || ""),
                  file: String(saved.file || ""),
                  tags: String(saved.tags || ""),
                  fact: String(saved.fact || ""),
                  project: String(saved.project || "global"),
                  core: Boolean(saved.core),
                  updated: Boolean(saved.updated),
                  superseded: Array.isArray(saved.superseded) ? saved.superseded : [],
                  duplicate: Boolean(saved.duplicate),
                  warnings: saved.warnings,
                },
              })
            );
          },
          async remove(input) {
            const res = await deleteMemoryEntry(rootDir, input && input.id);
            return JSON.parse(
              JSON.stringify({
                deleted: Array.isArray(res.deleted) ? res.deleted : [],
                notFound: Array.isArray(res.notFound) ? res.notFound : [],
                total: Number(res.total || 0),
              })
            );
          },
          async sync() {
            const res = await syncVectors(rootDir);
            return JSON.parse(
              JSON.stringify({
                total: Number(res.total || 0),
                embedded: Number(res.embedded || 0),
                reused: Number(res.reused || 0),
                vecFile: String(res.vecFile || path.join(rootDir, "vectors.json")),
              })
            );
          },
          async importMemory(input) {
            const res = await importExistingMemory(rootDir, {
              limit: input && input.limit ? Number(input.limit) : undefined,
            });
            return JSON.parse(
              JSON.stringify({
                importedFactsCount: Array.isArray(res.importedFacts) ? res.importedFacts.length : 0,
                skippedFacts: Number(res.skippedFacts || 0),
                importedSessionsCount: Array.isArray(res.importedSessions) ? res.importedSessions.length : 0,
                skippedSessions: Number(res.skippedSessions || 0),
                total: Number(res.syncResult && res.syncResult.total ? res.syncResult.total : 0),
              })
            );
          },
          async getSessionMarkdown(input) {
            const relFile = String((input && input.file) || "");
            return {
              file: relFile,
              markdown: readSessionMarkdown(rootDir, relFile),
            };
          },
        });
        if (rpcReg) registrations.push(rpcReg);
      }

      if (ctx && ctx.tool && typeof ctx.tool.transform === "function") {
        const toolReg = await ctx.tool.transform(function (editor) {
          editor.add({
            name: "memory_store",
            description: "Atomically store or update a persistent memory fact in a topic file and update semantic vectors immediately. Supports in-place updates via id, superseding outdated facts via supersedes, project scoping, and core pinning.",
            input: {
              type: "object",
              properties: {
                topic: {
                  type: "string",
                  description: "Topic filename slug without .md (e.g. preferences, decisions, environment, agent-behavior, tools)"
                },
                tags: {
                  type: "string",
                  description: "Comma-separated keywords for retrieval"
                },
                fact: {
                  type: "string",
                  description: "Concise one-line statement of the fact, decision, or preference"
                },
                id: {
                  type: "string",
                  description: "Optional explicit ID (auto-generated as <topic>-<nnn> when omitted; updates in place if ID already exists)"
                },
                supersedes: {
                  type: "string",
                  description: "Optional ID (or comma-separated IDs) of outdated memory entries to delete when storing this replacement"
                },
                project: {
                  type: "string",
                  description: "Optional project scope slug/path or 'global' (default: 'global')"
                },
                core: {
                  type: "boolean",
                  description: "Optional flag to pin this fact as a core memory injected on every turn regardless of prompt query"
                }
              },
              required: ["topic", "tags", "fact"],
              additionalProperties: false
            },
            execute: async function (input) {
              const saved = await storeMemoryFact(rootDir, input);
              const verb = saved.duplicate ? "Kept existing" : (saved.updated ? "Updated" : "Stored");
              const extra = [];
              if (saved.project && saved.project !== "global") extra.push("project=" + saved.project);
              if (saved.core) extra.push("core=true");
              if (saved.superseded && saved.superseded.length > 0) extra.push("superseded: " + saved.superseded.join(", "));
              const suffix = extra.length > 0 ? " (" + extra.join(", ") + ")" : "";
              return {
                content: verb + " [" + saved.id + "] in " + saved.file + suffix + (saved.duplicate ? " (no write):\n" : " and updated vectors.json:\n") + saved.fact + (saved.warnings.length ? "\nWarnings:\n" + saved.warnings.join("\n") : "")
              };
            }
          });

          editor.add({
            name: "memory_delete",
            description: "Delete one or more outdated or incorrect memory entries by ID from their Markdown source files (topics/*.md or sessions/*.md) and vectors.json.",
            input: {
              type: "object",
              properties: {
                id: {
                  type: "string",
                  description: "Memory entry ID to delete (or comma-separated IDs, e.g. 'env-007' or 'env-007, dec-002')"
                }
              },
              required: ["id"],
              additionalProperties: false
            },
            execute: async function (input) {
              const res = await deleteMemoryEntry(rootDir, input.id);
              if (res.deleted.length === 0) {
                return {
                  content: "No matching memory entry found for ID: " + res.notFound.join(", ")
                };
              }
              const summary = res.deleted.map(function (d) {
                return "[" + d.id + "] from " + d.file;
              }).join(", ");
              const missing = res.notFound.length > 0 ? " (not found: " + res.notFound.join(", ") + ")" : "";
              return {
                content: "Deleted " + summary + " and updated vectors.json" + missing + "."
              };
            }
          });

          editor.add({
            name: "memory_search",
            description: "Search persistent local memory (both atomic topic facts and session checkpoint summaries) using hybrid semantic + BM25 keyword matching.",
            input: {
              type: "object",
              properties: {
                query: {
                  type: "string",
                  description: "Search query or keywords"
                },
                mode: {
                  type: "string",
                  enum: ["hybrid", "semantic", "grep"],
                  description: "Search mode (default: hybrid)"
                },
                topN: {
                  type: "number",
                  description: "Maximum results to return (default: 8)"
                },
                project: {
                  type: "string",
                  description: "Optional project scope filter ('all' for all projects, 'global' for global only, or a project name/path)"
                },
                coreOnly: {
                  type: "boolean",
                  description: "When true, only return pinned core memories"
                }
              },
              required: ["query"],
              additionalProperties: false
            },
            execute: async function (input) {
              const hits = await searchMemory(rootDir, input.query, input.mode || "hybrid", input.topN || 8, {
                project: input.project || "all",
                coreOnly: Boolean(input.coreOnly)
              });
              if (hits.length === 0) {
                return { content: "No matching memory entries found." };
              }
              const formatted = hits.map(function (h) {
                const badges = [];
                if (h.entry.core) badges.push("core");
                if (h.entry.project && h.entry.project !== "global") badges.push("project:" + h.entry.project);
                const badgeStr = badges.length > 0 ? " [" + badges.join(",") + "]" : "";
                return h.score.toFixed(3) + "  [" + h.entry.id + "]" + badgeStr + " " + h.entry.fact + "  (" + h.entry.file + ")";
              }).join("\n");
              return { content: formatted };
            }
          });

          editor.add({
            name: "memory_checkpoint",
            description: "Save a numbered session checkpoint summary to sessions/YYYY-MM-DD_<slug>-<NN>.md and index it into vectors.json.",
            input: {
              type: "object",
              properties: {
                slug: {
                  type: "string",
                  description: "Short kebab-case session topic slug"
                },
                title: {
                  type: "string",
                  description: "Short descriptive title for the checkpoint"
                },
                summary: {
                  type: "string",
                  description: "Markdown summary body (What was built/fixed/decided, Key decisions, Files changed, Problems solved, Outcome)"
                },
                project: {
                  type: "string",
                  description: "Project path or 'global'"
                },
                contextPct: {
                  type: "number",
                  description: "Optional context usage percentage"
                }
              },
              required: ["slug", "title", "summary"],
              additionalProperties: false
            },
            execute: async function (input) {
              const saved = await storeSessionCheckpoint(rootDir, input);
              return {
                content: "Saved and indexed session checkpoint: " + saved.filename
              };
            }
          });
        });
        if (toolReg) registrations.push(toolReg);
      }

      if (ctx && ctx.session && typeof ctx.session.hook === "function") {
        const sessionContextCache = new Map();
        const lastSessionTextByProject = new Map();
        const ctxReg = await ctx.session.hook("context", async function (event) {
          const activeProject = (event && event.directory) || defaultProject || "global";
          const projectScope = normalizeProjectScope(activeProject);
          const sessionId = event && (event.sessionID || event.sessionId || (event.session && event.session.id))
            ? String(event.sessionID || event.sessionId || event.session.id)
            : "";
          const userText = extractFirstUserText(event && event.messages);
          const trimmedFirst = String(userText || "").trim();
          const isCompressedHead = trimmedFirst.startsWith("[Compressed conversation section]");

          if (sessionId && sessionContextCache.has(sessionId)) {
            if (Array.isArray(event.system)) {
              event.system.push({ type: "text", text: sessionContextCache.get(sessionId) });
            }
            return;
          }

          if (!sessionId && isCompressedHead && lastSessionTextByProject.has(projectScope)) {
            if (Array.isArray(event.system)) {
              event.system.push({ type: "text", text: lastSessionTextByProject.get(projectScope) });
            }
            return;
          }

          const ctxKey = (sessionId || trimmedFirst) + "::" + projectScope;
          if (sessionContextCache.has(ctxKey)) {
            if (Array.isArray(event.system)) {
              event.system.push({ type: "text", text: sessionContextCache.get(ctxKey) });
            }
            return;
          }

          const topicSlugs = getTopicSlugs(rootDir);
          const lines = [
            "<local-memory-plugin>",
            "Persistent memory (`opencode-local-memory`) is active at: " + rootDir,
            "Available topics: " + (topicSlugs.join(", ") || "preferences, decisions, environment, agent-behavior") + " (or pass any new topic slug).",
            "",
            "AUTOMATIC STORAGE (via `memory_store` / `memory_delete` — no prompting needed):",
            "Before your final response, call `memory_store` in the SAME turn whenever: (1) user states a preference/convention/rule, (2) an architecture or workflow decision is made, (3) a non-obvious environment/path/port/tooling fact is found, or (4) the user corrects you. Pass `id` or `supersedes` (or `memory_delete`) when replacing outdated facts. Never store trivial exchanges, transient debugging steps, duplicates of AGENTS.md, or secrets.",
            "",
            "WHERE TO STORE:",
            "- Global (`project: 'global'`): cross-project coding style, tooling preferences, agent behavior, and environment facts. Pass `core: true` only for critical invariants that are NOT already in AGENTS.md.",
            "- Project-scoped (`project: '<repo-or-path>'`): project-specific architecture, asset IDs, endpoints, or conventions.",
            "",
            "AUTOMATIC RECALL & CHECKPOINTS:",
            "- Call `memory_search` (`mode: 'hybrid' | 'semantic' | 'grep'`) when the user references past work or deeper recall is needed.",
            "- At the end of significant work sessions, call `memory_checkpoint` with `slug`, `title`, and a distilled `summary`."
          ];

          const coreMemories = getCoreMemories(rootDir, activeProject, userText);
          const coreIds = new Set();
          if (coreMemories.length > 0) {
            lines.push("Pinned core memories:");
            for (const entry of coreMemories) {
              coreIds.add(entry.id);
              lines.push("- [" + entry.id + "] (" + entry.file + "): " + entry.fact);
            }
          }

          if (userText && userText.trim().length >= 5) {
            const hits = await searchMemory(rootDir, userText, "hybrid", Math.max(topK * 2, 10), { project: activeProject }).catch(function () { return []; });
            const relevant = [];
            let sessionCount = 0;
            for (const h of hits) {
              if (h.score < minScore || coreIds.has(h.entry.id)) continue;
              const isSession = String(h.entry.id || "").startsWith("session:");
              if (isSession && sessionCount >= 2) continue;
              if (isSession) sessionCount++;
              relevant.push(h);
              if (relevant.length >= topK) break;
            }
            if (relevant.length > 0) {
              lines.push("Auto-recalled memories for this prompt:");
              for (const h of relevant) {
                lines.push("- [" + h.entry.id + "] (" + h.entry.file + "): " + h.entry.fact);
              }
            }
          }

          lines.push("</local-memory-plugin>");
          const contextText = lines.join("\n");
          if (sessionId) sessionContextCache.set(sessionId, contextText);
          sessionContextCache.set(ctxKey, contextText);
          lastSessionTextByProject.set(projectScope, contextText);
          lastContextKey = ctxKey;
          lastContextText = contextText;
          if (Array.isArray(event.system)) {
            event.system.push({ type: "text", text: contextText });
          }
        });
        if (ctxReg) registrations.push(ctxReg);

        const compReg = await ctx.session.hook("compaction", async function (event) {
          const explicitSummary = event && typeof event.summary === "string" ? event.summary.trim() : "";
          if (explicitSummary.length < 40) {
            return;
          }
          const lastText = extractLastUserText(event.messages);
          const slug = lastText
            ? lastText.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim().split(/\s+/).slice(0, 4).join("-") || "compaction"
            : "compaction";
          const projectDir = (ctx.location && ctx.location.directory) ? ctx.location.directory : "global";
          await storeSessionCheckpoint(rootDir, {
            slug: slug,
            title: "Compaction Checkpoint (" + slug + ")",
            project: projectDir,
            summary: "## What was built/fixed/decided\n\n" + explicitSummary
          }).catch(function (err) {
            console.error("local-memory compaction checkpoint error:", err);
          });
        });
        if (compReg) registrations.push(compReg);
      }

      const stampFile = path.join(rootDir, ".last-maintain");
      let shouldMaintain = true;
      try {
        if (fs.existsSync(stampFile)) {
          const ageMs = Date.now() - fs.statSync(stampFile).mtimeMs;
          shouldMaintain = ageMs > 24 * 60 * 60 * 1000;
        }
      } catch {
        shouldMaintain = false;
      }
      if (shouldMaintain && !(options && options.skipAutoMaintain)) {
        Promise.resolve().then(function () {
          return maintainMemory(rootDir);
        }).catch(function () {});
      }

      return async function () {
        for (const reg of registrations) {
          if (reg && typeof reg.dispose === "function") {
            await reg.dispose();
          }
        }
      };
    }
  };
}

const server = createPluginDefinition();
export default server;
export {
  server,
  MemoryRpc,
  resolveMemoryDir,
  resolveConfigDir,
  resolveDbPath,
  ensureMemoryLayout,
  installPlugin,
  importExistingMemory,
  parseAgentsMarkdownRules,
  parseTopicEntries,
  parseSessionEntries,
  nextTopicId,
  getTopicSlugs,
  getCoreMemories,
  isUmbrellaProject,
  normalizeProjectScope,
  getProjectLeaf,
  matchesProjectScope,
  detectProjectsFromText,
  computeLexicalScore,
  loadCachedVectors,
  syncVectors,
  searchMemory,
  storeMemoryFact,
  deleteMemoryEntry,
  maintainMemory,
  storeSessionCheckpoint,
  readSessionMarkdown,
  executeMemoryQuery,
  auditMemory
};

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const cmd = process.argv[2] || "sync";
  let customDir = process.env.OPENCODE_MEMORY_DIR || "";
  const dirFlagIdx = process.argv.indexOf("--dir");
  if (dirFlagIdx !== -1 && process.argv[dirFlagIdx + 1]) {
    customDir = process.argv[dirFlagIdx + 1];
  }
  const dbFlagIdx = process.argv.indexOf("--db");
  const customDb = (dbFlagIdx !== -1 && process.argv[dbFlagIdx + 1]) ? process.argv[dbFlagIdx + 1] : undefined;
  const agentsFlagIdx = process.argv.indexOf("--agents");
  const customAgents = (agentsFlagIdx !== -1 && process.argv[agentsFlagIdx + 1]) ? process.argv[agentsFlagIdx + 1] : undefined;
  const limitFlagIdx = process.argv.indexOf("--limit");
  const customLimit = (limitFlagIdx !== -1 && process.argv[limitFlagIdx + 1]) ? parseInt(process.argv[limitFlagIdx + 1], 10) : undefined;
  const withImport = process.argv.includes("--import");
  const rootDir = resolveMemoryDir(customDir || undefined);

  if (cmd === "audit") {
    const result = auditMemory(rootDir);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } else if (cmd === "install" || cmd === "init" || cmd === "setup") {
    installPlugin({
      directory: customDir || undefined,
      importExisting: withImport,
      dbPath: customDb,
      agentsFiles: customAgents,
      limit: customLimit
    }).then(function (res) {
      console.log("opencode-local-memory installed:");
      console.log("  Config file:   " + res.serverConfigFile + " (" + res.serverStatus + ")");
      console.log("  Memory folder: " + res.memoryDir);
      if (res.importResult) {
        console.log(
          "  Imported:      " +
          res.importResult.importedFacts.length + " rules from AGENTS.md, " +
          res.importResult.importedSessions.length + " sessions from opencode.db"
        );
      }
      console.log("  Vectors cache: " + res.syncResult.vecFile + " (" + res.syncResult.total + " entries ready)");
    }).catch(function (err) {
      console.error("Install failed:", err);
      process.exit(1);
    });
  } else if (cmd === "import" || cmd === "backfill") {
    const asJson = process.argv.includes("--json");
    importExistingMemory(rootDir, {
      dbPath: customDb,
      agentsFiles: customAgents,
      limit: customLimit
    }).then(function (res) {
      if (asJson) {
        console.log(JSON.stringify(res));
        return;
      }
      console.log("opencode-local-memory import complete:");
      console.log("  Rules imported:    " + res.importedFacts.length + " (skipped " + res.skippedFacts + " existing)");
      console.log("  Sessions imported: " + res.importedSessions.length + " (skipped " + res.skippedSessions + " existing)");
      console.log("  Vectors cache:     " + res.syncResult.vecFile + " (" + res.syncResult.total + " total entries)");
    }).catch(function (err) {
      console.error("Import failed:", err);
      process.exit(1);
    });
  } else if (cmd === "sync" || cmd === "embed") {
    syncVectors(rootDir).then(function (res) {
      console.log("Synced " + res.total + " memory entries (" + res.embedded + " newly embedded, " + res.reused + " cached) -> " + res.vecFile);
    }).catch(function (err) {
      console.error("Sync failed:", err);
      process.exit(1);
    });
  } else if (cmd === "search" || cmd === "recall") {
    const query = process.argv[3] || "";
    const mode = cmd === "recall" ? "grep" : (process.argv[4] || "hybrid");
    const topN = parseInt(process.argv[5] || "8", 10);
    searchMemory(rootDir, query, mode, topN).then(function (hits) {
      for (const h of hits) {
        console.log(h.score.toFixed(3) + "  [" + h.entry.id + "] " + h.entry.fact + "  (" + h.entry.file + ")");
      }
    }).catch(function (err) {
      console.error("Search failed:", err);
      process.exit(1);
    });
  } else if (cmd === "store") {
    const topic = process.argv[3];
    const tags = process.argv[4];
    const fact = process.argv.slice(5).join(" ");
    storeMemoryFact(rootDir, { topic: topic, tags: tags, fact: fact }).then(function (entry) {
      console.log("Stored [" + entry.id + "] in " + entry.file);
    }).catch(function (err) {
      console.error("Store failed:", err);
      process.exit(1);
    });
  } else if (cmd === "store-json") {
    const payloadIdx = process.argv.indexOf("--payload");
    const rawPayload = (payloadIdx !== -1 && process.argv[payloadIdx + 1]) ? process.argv[payloadIdx + 1] : "{}";
    const parsedPayload = JSON.parse(rawPayload);
    storeMemoryFact(rootDir, parsedPayload).then(function (entry) {
      const out = Object.assign({}, entry);
      delete out.vector;
      delete out._haystack;
      console.log(JSON.stringify(out));
    }).catch(function (err) {
      console.error("Store JSON failed:", err);
      process.exit(1);
    });
  } else if (cmd === "delete-json") {
    const payloadIdx = process.argv.indexOf("--payload");
    const rawPayload = (payloadIdx !== -1 && process.argv[payloadIdx + 1]) ? process.argv[payloadIdx + 1] : "{}";
    const parsedPayload = JSON.parse(rawPayload);
    deleteMemoryEntry(rootDir, parsedPayload.id).then(function (res) {
      console.log(JSON.stringify(res));
    }).catch(function (err) {
      console.error("Delete JSON failed:", err);
      process.exit(1);
    });
  } else if (cmd === "delete" || cmd === "rm") {
    const id = process.argv.slice(3).join(",");
    deleteMemoryEntry(rootDir, id).then(function (res) {
      console.log("Deleted " + res.deleted.length + " entries; remaining: " + res.total);
    }).catch(function (err) {
      console.error("Delete failed:", err);
      process.exit(1);
    });
  } else if (cmd === "maintain" || cmd === "clean") {
    const pruneImported = process.argv.includes("--prune-imported");
    maintainMemory(rootDir, { pruneImportedRules: pruneImported }).then(function (res) {
      console.log("Memory maintenance complete: removed " + res.deletedCount + " duplicate/stub entries; " + res.total + " active entries synced.");
    }).catch(function (err) {
      console.error("Maintain failed:", err);
      process.exit(1);
    });
  }
}
