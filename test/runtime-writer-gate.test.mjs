import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflows = [
  [".github/workflows/rapna-sync.yml", ["sync", "current_parity"]],
  [".github/workflows/safety-gate-sync.yml", ["safety_gate", "oecd"]],
  [".github/workflows/oecd-historical-reconcile.yml", ["reconcile"]],
  [".github/workflows/oecd-recent-freshness-retry.yml", ["retry-recent-if-stale"]],
  [".github/workflows/rasff-control.yml", ["recent", "reconcile"]],
  [".github/workflows/revision-control-active.yml", ["bounded"]],
  [".github/workflows/revision-control-cycle.yml", ["cycle"]],
  [".github/workflows/safety-gate-f2b-resilient-controller.yml", ["control"]],
];

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const jobBlock = (workflow, job) => {
  const lines = workflow.split(/\r?\n/u);
  const start = lines.findIndex((line) => line === `  ${job}:`);
  assert.notEqual(start, -1, `missing job ${job}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  [A-Za-z0-9_-]+:\s*$/u.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join("\n");
};

test("runtime writer gate has a strict versioned contract", () => {
  const config = JSON.parse(read("ops/runtime-write-freeze.json"));
  assert.deepEqual(Object.keys(config).sort(), ["frozen","legacyWritersRetired","reason","schemaVersion"]);
  assert.equal(config.schemaVersion,1);
  assert.equal(typeof config.frozen,"boolean");
  assert.equal(config.legacyWritersRetired, true);
  assert.ok(config.reason===null || typeof config.reason==="string" && config.reason.length<=200);
  const guard = read("scripts/runtime-write-guard.mjs");
  assert.match(guard, /RUNTIME_WRITE_GATE/u);
  assert.match(guard, /allowed=/u);
  assert.match(guard, /frozen=/u);
  assert.match(guard, /process\.env\.GITHUB_OUTPUT/u);
});

test("retirement disallows every legacy writer even when the manual freeze is open", t => {
  const root = mkdtempSync(join(tmpdir(), "vigia-writer-gate-"));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "ops"));
  const script = join(root, "scripts", "guard.mjs");
  writeFileSync(script, read("scripts/runtime-write-guard.mjs"));
  for (const [index, config, expected] of [
    [0, { schemaVersion:1, frozen:false, legacyWritersRetired:true, reason:"native" }, "allowed=false\nfrozen=false\n"],
    [1, { schemaVersion:1, frozen:true, legacyWritersRetired:true, reason:"native" }, "allowed=false\nfrozen=true\n"],
    [2, { schemaVersion:1, frozen:false, reason:"missing ownership configuration" }, null],
  ]) {
    const output = join(root, "output-" + index);
    writeFileSync(join(root, "ops", "runtime-write-freeze.json"), JSON.stringify(config));
    const run = spawnSync(process.execPath, [script], { env:{ GITHUB_OUTPUT:output }, encoding:"utf8" });
    if (expected === null) {
      assert.notEqual(run.status, 0);
      assert.throws(() => readFileSync(output), { code:"ENOENT" });
    } else {
      assert.equal(run.status, 0, run.stderr);
      assert.ok(readFileSync(output, "utf8").startsWith(expected));
    }
  }
});

test("every production D1 writer is gated by the reusable writer gate", () => {
  let writerJobs = 0;
  for (const [path, jobs] of workflows) {
    const workflow = read(path);
    assert.match(workflow, /writer_gate:\n\s+uses: \.\/\.github\/workflows\/runtime-writer-gate\.yml/u, path);
    for (const job of jobs) {
      const block = jobBlock(workflow, job);
      writerJobs += 1;
      assert.match(block, /needs: (?:writer_gate|\[writer_gate, runtime_target(?:, native_owner)?\])/u, `${path}:${job} missing writer gate dependency`);
      assert.match(block, /if: needs\.writer_gate\.outputs\.allowed == 'true'/u,
        `${path}:${job} missing gate condition`);
    }
  }
  assert.equal(writerJobs, 11);
});

test("proof workflow exercises both open and frozen branches without a production endpoint", () => {
  const proof = read(".github/workflows/runtime-writer-gate-proof.yml");
  assert.match(proof, /simulated_writer:/u);
  assert.match(proof, /needs\.writer_gate\.outputs\.allowed == 'true'/u);
  assert.match(proof, /frozen_observer:/u);
  assert.match(proof, /needs\.writer_gate\.outputs\.frozen == 'true'/u);
  assert.doesNotMatch(proof, /chatgpt\.site|workers\.dev|curl|fetch\(/u);
});
