import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const code = readFileSync(new URL("./compact-source-observation.exec.js", import.meta.url), "utf8");
const now = Date.parse("2026-11-27T19:42:10Z");
const at = new Date(now - 300_000).toISOString();
const slot = Math.floor(now / 300_000);
const clock = class extends Date { static now() { return now; } };
const sources = ["AESAN", "RAPNA", "SAFETY GATE", "OECD", "RASFF"];
const baselineId = "10119451";

function fixture() {
  const safetyGateCoverage = [{ id:baselineId, status:"active", partial:0 }];
  const leases = sources.map(source => ({ source, epoch:6, free:1, expires:0, committing:0 }));
  const states = sources.map(source => ({ source, mode:"recent", revision:1, slot, attempt:at, success:at,
    lastErrorAt:null, lastErrorCode:null, errorsTotal:9, checkpoint:{ complete:true } }));
  const receipts = sources.map(source => ({ source, latest:{
    source, mode:"recent", revision:1, slot, status:"COMMITTED", complete:true, code:null, at,
  } }));
  const cursor = { source:"SAFETY GATE", mode:"supplement", restarted:true, cursor:JSON.stringify({
    reports:[{ reference:"Report-2026-47" }], index:0, offset:12, normalizedPrefixVersion:2,
  }) };
  const supplement = { source:"SAFETY GATE", mode:"supplement", revision:32, slot,
    checkpoint:{ cursor:JSON.stringify(cursor), done:false } };
  states.push(supplement);
  const snapshot = { control:{ epoch:6, enabled:1, mask:31 }, leases, states, receipts, pending:[], safetyGateCoverage };
  const calls = [];
  async function observe({ wrongDb = false, wrongVersion = false, metadata = {} } = {}) {
    const cloudflare = { async request(request) {
      calls.push(request);
      if (request.method === "POST") {
        assert.match(request.path, /\/d1\/database\/94116b96-595c-421d-9357-0a681564deef\/query$/u);
        assert.match(request.body.sql, /^WITH\b/u);
        assert.doesNotMatch(request.body.sql, /\b(?:INSERT|UPDATE|DELETE|REPLACE|ALTER|CREATE|DROP)\b/iu);
        assert.equal(request.body.params.length, 35);
        assert.equal(new Set(request.body.params.slice(7)).size, 28);
        const results = [Object.fromEntries(Object.entries(snapshot).map(([k, v]) => [k, JSON.stringify(v)]))];
        return { success:true, result:[{ success:true, results, meta:{
          served_by_primary:true, rows_written:0, changed_db:false, rows_read:84, ...metadata,
        } }] };
      }
      assert.equal(request.method, "GET");
      if (request.path.endsWith("/deployments")) return { success:true, result:{ deployments:[{ id:"test-deployment",
        versions:[{ version_id:"test-version", percentage:wrongVersion ? 50 : 100 }],
      }] } };
      if (request.path.endsWith("/schedules")) return { success:true, result:{ schedules:[{ cron:"*/5 * * * *" }] } };
      assert.ok(request.path.endsWith("/settings"));
      return { success:true, result:{ bindings:[{ name:"DB", type:"d1",
        id:wrongDb ? "other" : "94116b96-595c-421d-9357-0a681564deef" }] } };
    } };
    const result = await runInNewContext(code, { accountId:"test", cloudflare, Date:clock })();
    return JSON.parse(JSON.stringify(result));
  }
  return { snapshot, supplement, calls, observe };
}

test("compact observation keeps receipts, official parity and V32 coverage independent", async () => {
  const f = fixture();
  f.snapshot.safetyGateCoverage.push(
    { id:"10119631", status:"active", partial:0 },
    { id:"10119732", status:"active", partial:1 },
    { id:"10119733", status:"withdrawn", partial:0 },
  );
  const result = await f.observe();
  assert.equal(result.status, "OBSERVED");
  assert.equal(f.calls.length, 4);
  assert.deepEqual(result.read, { rows:84, writes:0, changed:false, primary:true });
  assert.ok(result.sources.every(source => source.recentStatus === "COMMITTED_SCOPE" &&
    source.officialParity === "UNKNOWN" && source.recent.errorsTotal === 9 && source.recent.errorInWindow === null));
  assert.deepEqual(result.safetyGate.active, ["10119631", "10119732"]);
  assert.deepEqual(result.safetyGate.complete, ["10119631"]);
  assert.deepEqual(result.safetyGate.incomplete, ["10119732"]);
  assert.equal(result.safetyGate.missing.length, 25);
  assert.ok(result.safetyGate.missing.includes("10119733"));
  assert.equal(result.safetyGate.coverageStatus, "HOLD");
  assert.equal(result.safetyGate.cursor.offset, 12);
});

test("coverage requires the complete control row and all 27 official details", async () => {
  const f = fixture();
  const { safetyGate:{ missing } } = await f.observe();
  f.snapshot.safetyGateCoverage.push(...missing.map(id => ({ id, status:"active", partial:0 })));
  assert.equal((await f.observe()).safetyGate.coverageStatus, "PASS");
  f.snapshot.safetyGateCoverage[0].status = "withdrawn";
  assert.equal((await f.observe()).safetyGate.coverageStatus, "UNKNOWN");
});

test("an unresolved lease and a new error remain visible independently of old counters", async () => {
  const f = fixture();
  f.snapshot.leases.find(row => row.source === "RASFF").committing = 1;
  Object.assign(f.snapshot.states.find(row => row.source === "RASFF"), {
    lastErrorAt:new Date(now - 5_000).toISOString(), lastErrorCode:"SOURCE_ERROR", errorsTotal:10,
  });
  const result = await f.observe();
  const rasff = result.sources.find(r => r.source === "RASFF");
  assert.equal(rasff.recentStatus, "UNKNOWN");
  assert.equal(rasff.integrity, "UNKNOWN_OR_IN_FLIGHT");
  assert.equal(rasff.recent.errorInWindow.code, "SOURCE_ERROR");
  assert.equal(rasff.recent.errorsTotal, 10);
  assert.equal(result.sources[0].recent.errorInWindow, null);
});

test("an unverified D1 read or disputed Runner identity cannot certify health", async () => {
  for (const metadata of [{ served_by_primary:false }, { rows_written:1 }, { changed_db:true }]) {
    const result = await fixture().observe({ metadata });
    assert.equal(result.status, "UNKNOWN");
    assert.equal(result.error, "D1_PRIMARY_READ_UNPROVEN");
  }
  for (const config of [{ wrongDb:true }, { wrongVersion:true }]) {
    const result = await fixture().observe(config);
    assert.equal(result.status, "UNKNOWN");
    assert.equal(result.runner.error, "RUNNER_ASSIGNMENT_UNCERTAIN");
    assert.ok(result.sources.every(r => r.recentStatus === "UNKNOWN"));
  }
});

test("a missing receipt, unparsed cursor and truncated pending sample are visible", async () => {
  const f = fixture();
  f.snapshot.receipts[0].latest = null;
  f.supplement.checkpoint = { cursor:"bad", done:false };
  f.snapshot.pending = Array.from({ length:101 }, (_, index) => ({ source:"OECD", id:String(index) }));
  const result = await f.observe();
  assert.equal(result.sources[0].recentStatus, "UNKNOWN");
  assert.equal(result.safetyGate.cursor.status, "UNKNOWN");
  assert.equal(result.pendingTruncated, true);
  assert.equal(result.sources.find(r => r.source === "OECD").pending.length, 100);
});
