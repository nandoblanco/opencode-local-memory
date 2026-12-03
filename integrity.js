"use strict";

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const queues = new Map();
const sources = new Map();
const debug = false;

export function configureIntegrity(rootDir, options) {
  for (const key of ["ruleFiles", "skillDirectories"]) {
    if (options[key] !== undefined && (!Array.isArray(options[key]) || options[key].some(function (file) { return typeof file !== "string" || !path.isAbsolute(file); }))) throw new Error(key + " must be an array of absolute paths.");
  }
  sources.set(path.resolve(rootDir), options);
}

export function serializeMemoryWrite(rootDir, run) {
  const key = path.resolve(rootDir);
  const previous = queues.get(key) || Promise.resolve();
  const pending = previous.catch(function () {}).then(async function () {
    fs.mkdirSync(key, { recursive: true });
    const lock = path.join(key, ".write-lock");
    try {
      fs.mkdirSync(lock);
    } catch (error) {
      if (error.code === "EEXIST") throw new Error("Memory is busy or has a stale .write-lock; inspect the writer before retrying.");
      throw error;
    }
    try {
      if (debug) console.log("memory write: lock acquired");
      return await run();
    } finally {
      fs.rmdirSync(lock);
    }
  });
  queues.set(key, pending);
  return pending.finally(function () {
    if (queues.get(key) === pending) queues.delete(key);
  });
}

export function normalizeFact(fact) {
  return String(fact || "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function validateFactWrite(input, entries, normalizeScope) {
  if (!input || typeof input.fact !== "string" || !input.fact.trim()) throw new Error("Memory fact must not be empty.");
  const id = input.id === undefined ? "" : input.id;
  if (typeof id !== "string" || (id && !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id))) throw new Error("Invalid memory ID; use letters, numbers, underscores, and hyphens.");
  if (input.topic !== undefined && (typeof input.topic !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(input.topic))) throw new Error("Invalid memory topic slug.");
  const raw = input.supersedes === undefined ? [] : (Array.isArray(input.supersedes) ? input.supersedes : String(input.supersedes).split(","));
  const supersedes = raw.map(function (item) { return String(item).trim(); });
  if (supersedes.some(function (item) { return !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(item); })) throw new Error("Invalid supersedes ID.");
  if (new Set(supersedes).size !== supersedes.length || supersedes.includes(id)) throw new Error("Duplicate or self-referencing supersedes IDs.");
  const ids = new Map();
  for (const entry of entries) {
    if (ids.has(entry.id)) throw new Error("Ambiguous duplicate memory ID: " + entry.id);
    ids.set(entry.id, entry);
  }
  for (const target of supersedes) {
    if (!ids.has(target)) throw new Error("Unknown supersedes ID: " + target);
  }
  const project = normalizeScope(input.project);
  const duplicate = entries.find(function (entry) {
    return entry.id !== id && normalizeScope(entry.project) === project && normalizeFact(entry.fact) === normalizeFact(input.fact);
  });
  if (duplicate && (id || supersedes.length)) throw new Error("Replacement duplicates " + duplicate.id + "; keep the existing entry or explicitly revise the replacement.");
  return { id, supersedes, duplicate, project };
}

export function commitMemoryFiles(changes) {
  const originals = new Map();
  const committed = [];
  try {
    if (debug) console.log("memory commit: staged file count", changes.size);
    for (const [file, text] of changes) {
      originals.set(file, fs.existsSync(file) ? fs.readFileSync(file) : null);
      const temporary = file + ".write-" + process.pid;
      try {
        fs.writeFileSync(temporary, text, "utf8");
        fs.renameSync(temporary, file);
        committed.push(file);
      } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      }
    }
  } catch (error) {
    if (debug) console.error("memory commit: rolling back", committed.length);
    for (const file of committed.reverse()) {
      const original = originals.get(file);
      try {
        if (original === null) fs.unlinkSync(file);
        else fs.writeFileSync(file, original);
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Memory commit and rollback failed; inspect source files before retrying.");
      }
    }
    throw error;
  }
}

export function readInstructionSources(rootDir) {
  const options = sources.get(path.resolve(rootDir)) || {};
  const files = new Set(options.ruleFiles || []);
  files.add(path.join(path.dirname(rootDir), "AGENTS.md"));
  files.add(path.join(os.homedir(), ".config", "opencode", "AGENTS.md"));
  for (let directory = process.cwd(); ; directory = path.dirname(directory)) {
    files.add(path.join(directory, "AGENTS.md"));
    if (path.dirname(directory) === directory) break;
  }
  const skillDirectories = options.skillDirectories || [
    path.join(os.homedir(), ".agents", "skills"),
    path.join(os.homedir(), ".config", "opencode", "skills"),
    path.join(process.cwd(), ".opencode", "skills"),
  ];
  for (const directory of skillDirectories) {
    if (!fs.existsSync(directory)) continue;
    for (const name of fs.readdirSync(directory)) files.add(path.join(directory, name, "SKILL.md"));
  }
  const result = [];
  for (const file of files) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile() || !file.endsWith(".md")) continue;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      if (line.trim().length >= 30) result.push({ source: file, fact: line.trim() });
    }
  }
  return result;
}

export function placementWarnings(fact, entries, instructions) {
  const warnings = [];
  const words = new Set(normalizeFact(fact).match(/[a-z0-9_-]{3,}/g) || []);
  for (const item of instructions.concat(entries.map(function (entry) { return { source: entry.file + "#" + entry.id, fact: entry.fact }; }))) {
    const other = new Set(normalizeFact(item.fact).match(/[a-z0-9_-]{3,}/g) || []);
    let shared = 0;
    for (const word of words) if (other.has(word)) shared++;
    if (words.size >= 4 && shared / Math.max(words.size, other.size) >= 0.65) {
      warnings.push("Possible overlap: " + item.source + ". Review keep/update/relocate/skip; no automatic merge.");
    }
    if (warnings.length === 5) break;
  }
  if (/\b(default model|installed version|permissions?\s*[=:]|current config|config(?:uration)? (?:is|uses|has))\b/i.test(fact)) {
    warnings.push("Mutable configuration claim: verify the live config; prefer storing the decision or reason, not a cached setting.");
  }
  return warnings;
}

export function auditMemory(rootDir) {
  const issues = [];
  const entries = [];
  const ids = new Set();
  const topics = path.join(rootDir, "topics");
  if (!fs.existsSync(topics)) issues.push("Missing topics directory.");
  if (fs.existsSync(topics)) {
    for (const name of fs.readdirSync(topics).filter(function (file) { return file.endsWith(".md"); })) {
      const file = path.join(topics, name);
      const text = fs.readFileSync(file, "utf8");
      for (const block of text.split(/(?=^- id: )/m)) {
        const id = block.match(/^- id:\s*(\S+)/);
        if (!id) continue;
        if (ids.has(id[1])) issues.push("Duplicate memory ID: " + id[1]);
        ids.add(id[1]);
        const fact = block.match(/^  fact:[ \t]*(.*)$/m);
        if (!fact || !fact[1].trim()) issues.push("Empty fact: " + id[1]);
        const tags = block.match(/^  tags: \[([^\]]*)\]/m);
        const project = block.match(/^  project:[ \t]*(.*)$/m);
        const core = block.match(/^  core:[ \t]*(true|false)/m);
        entries.push({ id: id[1], fact: fact ? fact[1].trim() : "", tags: tags ? tags[1].trim() : "", project: project ? project[1].trim() : "global", core: core ? core[1] === "true" : Boolean(tags && /(?:^|,)\s*core\s*(?:,|$)/i.test(tags[1])), file: "topics/" + name });
      }
    }
  }
  const vectorsFile = path.join(rootDir, "vectors.json");
  let vectors = [];
  if (fs.existsSync(vectorsFile)) {
    try {
      vectors = JSON.parse(fs.readFileSync(vectorsFile, "utf8"));
      if (!Array.isArray(vectors)) throw new Error("Expected an array");
    } catch (error) {
      issues.push("Invalid vectors.json: " + error.message);
      vectors = [];
    }
  }
  else if (entries.length) issues.push("Missing vectors.json.");
  const vectorIds = new Set();
  for (const vector of vectors) {
    if (vectorIds.has(vector.id)) issues.push("Duplicate vector ID: " + vector.id);
    vectorIds.add(vector.id);
    if (String(vector.file).startsWith("topics/") && !ids.has(vector.id)) issues.push("Orphan vector: " + vector.id);
  }
  const indexed = new Map(vectors.map(function (entry) { return [entry.id, entry]; }));
  for (const entry of entries) {
    const vector = indexed.get(entry.id);
    if (!vector) issues.push("Missing vector: " + entry.id);
    else if (["fact", "tags", "file"].some(function (field) { return entry[field] !== vector[field]; }) || entry.project !== (vector.project || "global") || entry.core !== Boolean(vector.core)) issues.push("Stale vector: " + entry.id);
  }
  return { ok: issues.length === 0, entries: entries.length, vectors: vectors.length, issues };
}
