"use strict";

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { it } from "node:test";
import { auditMemory, commitMemoryFiles, configureIntegrity, placementWarnings, readInstructionSources, validateFactWrite } from "../integrity.js";
import { storeMemoryFact, parseTopicEntries, importExistingMemory, server } from "../index.js";

async function fixture(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-integrity-"));
  configureIntegrity(directory, { ruleFiles: [], skillDirectories: [] });
  try {
    await run(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function snapshot(directory) {
  const result = {};
  for (const name of fs.readdirSync(directory, { recursive: true })) {
    const file = path.join(directory, name);
    if (fs.statSync(file).isFile()) result[name] = fs.readFileSync(file, "utf8");
  }
  return result;
}

it("rejects empty replacements and unknown supersedes without changing source or vectors", async function () {
  await fixture(async function (directory) {
    await storeMemoryFact(directory, { topic: "decisions", id: "dec-001", fact: "Preserve the original decision on failure." });
    const before = snapshot(directory);
    for (const input of [
      { id: "dec-001", fact: "   " },
      { supersedes: "missing-001", fact: "Replacement must not erase missing targets." },
      { id: "dec-001", supersedes: "dec-001", fact: "Self replacement is invalid." },
      { id: "../invalid", fact: "Unsafe ID cannot become a source record." },
    ]) {
      await assert.rejects(storeMemoryFact(directory, input));
      assert.deepEqual(snapshot(directory), before);
    }
  });
});

it("deduplicates exact facts within scope but preserves identical facts in separate projects", async function () {
  await fixture(async function (directory) {
    const first = await storeMemoryFact(directory, { topic: "decisions", project: "alpha", fact: "Use transaction boundaries for writes." });
    const before = snapshot(directory);
    const duplicate = await storeMemoryFact(directory, { topic: "tools", project: "alpha", fact: " USE   transaction boundaries for writes. " });
    assert.equal(duplicate.id, first.id);
    assert.equal(duplicate.duplicate, true);
    assert.deepEqual(snapshot(directory), before);
    await storeMemoryFact(directory, { topic: "decisions", project: "beta", fact: first.fact });
    assert.equal(parseTopicEntries(directory).length, 2);
  });
});

it("serializes concurrent auto IDs and refuses ambiguous existing IDs", async function () {
  await fixture(async function (directory) {
    const saved = await Promise.all(Array.from({ length: 5 }, function (_, index) {
      return storeMemoryFact(directory, { topic: "decisions", fact: "Concurrent independent decision number " + index });
    }));
    assert.equal(new Set(saved.map(function (entry) { return entry.id; })).size, 5);
    const text = fs.readFileSync(path.join(directory, "topics", "decisions.md"), "utf8");
    fs.writeFileSync(path.join(directory, "topics", "collision.md"), text);
    const before = snapshot(directory);
    await assert.rejects(storeMemoryFact(directory, { id: saved[0].id, fact: "Cannot select one of two originals." }), /Ambiguous/);
    assert.deepEqual(snapshot(directory), before);
  });
});

it("rolls back earlier source writes when a later commit fails", async function () {
  await fixture(async function (directory) {
    const first = path.join(directory, "original.md");
    fs.writeFileSync(first, "Original source bytes\r\n");
    assert.throws(function () {
      commitMemoryFiles(new Map([[first, "Changed"], [path.join(directory, "missing", "vectors.json"), "[]"]]));
    });
    assert.equal(fs.readFileSync(first, "utf8"), "Original source bytes\r\n");
  });
});

it("keeps placement and mutable-config matches advisory with named sources", function () {
  const fact = "Always keep the shared security approval rules in project instructions.";
  const warnings = placementWarnings(fact, [], [{ source: "project/AGENTS.md", fact }]);
  assert.match(warnings[0], /project\/AGENTS.md/);
  assert.match(warnings[0], /no automatic merge/);
  assert.ok(placementWarnings("The default model is configured dynamically.", [], []).length);
  assert.throws(function () { validateFactWrite({ fact: "Replacement", supersedes: ["x", "x"] }, [], function () { return "global"; }); });
});

it("routes imports through shared validation and exact scoped deduplication", async function () {
  await fixture(async function (directory) {
    const rules = path.join(directory, "AGENTS.md");
    fs.writeFileSync(rules, "# Rules\n\n- Preserve useful project decisions in contextual memory.\n");
    const options = { agentsFiles: [rules], includeSessions: false, skipSync: true };
    assert.equal((await importExistingMemory(directory, options)).importedFacts.length, 1);
    assert.equal((await importExistingMemory(directory, options)).skippedFacts, 1);
    assert.equal(parseTopicEntries(directory).length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, "vectors.json"), "utf8")).length, 1);
  });
});

it("preserves original facts and vectors when replacement embedding fails", async function () {
  await fixture(async function (directory) {
    await storeMemoryFact(directory, { topic: "decisions", id: "original", fact: "Original fact must survive embedding failure." });
    const moduleFile = path.join(directory, "failing-store.mjs");
    const sourceFile = fileURLToPath(new URL("../index.js", import.meta.url));
    const source = fs.readFileSync(sourceFile, "utf8")
      .replace('from "./rpc.js"', 'from ' + JSON.stringify(new URL("../rpc.js", import.meta.url).href))
      .replace('from "./integrity.js"', 'from ' + JSON.stringify(new URL("../integrity.js", import.meta.url).href))
      .replace("async function embedText(text) {", 'async function embedText(text) { throw new Error("Injected embedding failure");');
    fs.writeFileSync(moduleFile, source);
    const failing = await import(pathToFileURL(moduleFile).href);
    const before = snapshot(directory);
    await assert.rejects(failing.storeMemoryFact(directory, { id: "new", supersedes: "original", fact: "Replacement cannot be embedded." }), /Injected embedding failure/);
    assert.deepEqual(snapshot(directory), before);
  });
});

it("audits direct source edits without changing any files", async function () {
  await fixture(async function (directory) {
    await storeMemoryFact(directory, { topic: "decisions", id: "test-001", fact: "An audit must be read only." });
    assert.equal(auditMemory(directory).ok, true);
    const file = path.join(directory, "topics", "decisions.md");
    fs.appendFileSync(file, "\n- id: test-001\n  tags: []\n  fact: \n");
    const before = snapshot(directory);
    const result = auditMemory(directory);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some(function (issue) { return issue.startsWith("Duplicate memory ID:"); }));
    assert.ok(result.issues.some(function (issue) { return issue.startsWith("Empty fact:"); }));
    assert.deepEqual(snapshot(directory), before);
  });
});

it("refuses another process lock without stealing it", async function () {
  await fixture(async function (directory) {
    fs.mkdirSync(path.join(directory, ".write-lock"));
    const before = snapshot(directory);
    await assert.rejects(storeMemoryFact(directory, { fact: "Cannot race an existing writer." }), /busy/);
    assert.deepEqual(snapshot(directory), before);
    assert.ok(fs.existsSync(path.join(directory, ".write-lock")));
  });
});

it("exposes advisory metadata through RPC and agent results and detects direct tool edits", async function () {
  await fixture(async function (directory) {
    const hooks = new Map();
    const tools = [];
    let rpc;
    const dispose = await server.setup({
      options: { directory, skipAutoMaintain: true, skillDirectories: [] },
      rpc: { async register(schema, handlers) { rpc = handlers; return { dispose() {} }; } },
      tool: {
        async hook(name, handler) { hooks.set(name, handler); return { dispose() {} }; },
        async transform(run) { run({ add(tool) { tools.push(tool); } }); return { dispose() {} }; },
      },
    });
    try {
      const saved = await rpc.store({ topic: "decisions", tags: "config", fact: "The default model is a mutable configuration choice." });
      assert.ok(saved.entry.warnings.length);
      const duplicate = await tools.find(function (tool) { return tool.name === "memory_store"; }).execute({ topic: "decisions", tags: "config", fact: saved.entry.fact });
      assert.match(duplicate.content, /Kept existing/);
      const file = path.join(directory, "topics", "decisions.md");
      fs.appendFileSync(file, "\n- id: direct-001\n  tags: []\n  fact: Direct change has no vector.\n");
      const event = { tool: "patch", status: "completed", result: { content: "Edited" } };
      await hooks.get("execute.after")(event);
      assert.match(event.result.content, /Missing vector: direct-001/);
      assert.equal(parseTopicEntries(directory).length, 2);
    } finally {
      await dispose();
    }
  });
});

it("discovers explicitly configured rules and skills in arbitrary user layouts", async function () {
  await fixture(async function (directory) {
    const rules = path.join(directory, "custom-policy.md");
    const skills = path.join(directory, "custom-skills");
    fs.mkdirSync(path.join(skills, "example"), { recursive: true });
    fs.writeFileSync(rules, "Keep shared review policy in authoritative project instructions.\n");
    fs.writeFileSync(path.join(skills, "example", "SKILL.md"), "Use this domain procedure when processing example project data.\n");
    configureIntegrity(directory, { ruleFiles: [rules], skillDirectories: [skills] });
    const found = readInstructionSources(directory);
    assert.ok(found.some(function (entry) { return entry.source === rules; }));
    assert.ok(found.some(function (entry) { return entry.source === path.join(skills, "example", "SKILL.md"); }));
    assert.throws(function () { configureIntegrity(directory, { ruleFiles: "invalid" }); }, /array of absolute paths/);
  });
});
