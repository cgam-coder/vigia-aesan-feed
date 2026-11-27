async () => {
  const sources = ["AESAN", "RAPNA", "SAFETY GATE", "OECD", "RASFF"];
  const safetyGate = "SAFETY GATE";
  const controlId = "10119451";
  const tracked = [
    "10119631", "10119732", "10119733", "10119734", "10119735", "10119750", "10119755", "10119769",
    "10119770", "10119779", "10119796", "10119801", "10119834", "10119839", "10119848", "10119850",
    "10119854", "10119863", "10119864", "10119872", "10119885", "10119886", "10119887",
    "10119888", "10119889", "10119892", "10119896",
  ];
  const runner = "/accounts/" + accountId + "/workers/scripts/vigia-source-runner";
  const db = "/accounts/" + accountId + "/d1/database/94116b96-595c-421d-9357-0a681564deef/query";
  const now = Date.now();
  const slot = Math.floor(now / 300_000);
  const observationFrom = now - 6 * 60 * 60_000;
  const bindings = [1, slot, slot - 288, slot, Math.floor(observationFrom / 300_000), slot, safetyGate, controlId, ...tracked];
  const placeholders = tracked.map(() => "?").join(",");
  const sql = `WITH sources(source, bit) AS (VALUES
      ('AESAN',1),('RAPNA',2),('SAFETY GATE',4),('OECD',8),('RASFF',16))
    SELECT
      (SELECT json_object('epoch',epoch,'enabled',enabled,'mask',source_mask)
        FROM ingestion_control WHERE id=? LIMIT 1) AS control,
      (SELECT json_group_array(json_object('source',source,'epoch',epoch,'fence',fence,
        'free',owner IS NULL,'expires',expires_at,'committing',committing,
        'reconciledWithoutCommit',reconciled_without_commit)) FROM (
          SELECT l.* FROM sources s JOIN ingestion_leases l USING(source) LIMIT 5
        )) AS leases,
      (SELECT json_group_array(json_object('source',source,'mode',mode,'revision',revision,
        'slot',last_slot,'attempt',last_attempt_at,'success',last_success_at,'lastErrorAt',last_error_at,
        'lastErrorCode',last_error_code,'errorsTotal',error_count,
        'checkpoint',json(CASE WHEN source='SAFETY GATE' AND mode='supplement' THEN checkpoint
          ELSE json_remove(checkpoint,'$.cursor') END))) FROM (
          SELECT i.* FROM sources s JOIN ingestion_state i USING(source) LIMIT 20
        )) AS states,
      (SELECT json_group_array(json_object('source',s.source,'latest',json((
          SELECT body FROM ingestion_receipts r WHERE r.source=s.source AND r.mode='recent' AND r.slot<=?
          ORDER BY r.slot DESC LIMIT 1)),
        'lastComplete',json((
          SELECT body FROM ingestion_receipts r WHERE r.source=s.source AND r.mode='recent'
            AND r.slot BETWEEN ? AND ? AND r.body ->> '$.complete'=1 AND r.body ->> '$.code' IS NULL
          ORDER BY r.slot DESC LIMIT 1)),
        'lastErrorInWindow',json((
          SELECT body FROM ingestion_receipts r WHERE r.source=s.source AND r.mode='recent'
            AND r.slot BETWEEN ? AND ? AND r.body ->> '$.code' IS NOT NULL
          ORDER BY r.slot DESC LIMIT 1)))) FROM sources s) AS receipts,
      (SELECT json_group_array(json_object('source',source,'mode',mode,'id',source_record_id,
        'reference',reference,'reason',reason,'firstSeen',first_seen_at,'lastSeen',last_seen_at,
        'detailDue',detail_due_at,'detailAttempts',detail_attempts)) FROM (
          SELECT p.* FROM sources s JOIN ingestion_pending p USING(source) LIMIT 101
        )) AS pending,
      (SELECT json_group_array(json_object('id',i.source_record_id,'reference',a.reference,
        'status',a.status,'partial',a.canonical_json ->> '$.sourceData.partial'))
        FROM alert_source_identities i JOIN alerts a ON i.alert_id=a.id
        WHERE i.source=? AND a.source=i.source AND i.source_record_id IN (?,${placeholders}) LIMIT 28) AS safetyGateCoverage`;
  const describeError = value => value instanceof Error ? value.message : String(value);

  async function get(path) {
    const response = await cloudflare.request({ method:"GET", path });
    if (!response.success) throw new Error("WORKER_READ_UNAVAILABLE");
    return response.result;
  }

  async function workerEvidence() {
    const [deployment, schedule, settings] = await Promise.all([
      get(runner + "/deployments"), get(runner + "/schedules"), get(runner + "/settings"),
    ]);
    const active = deployment?.deployments?.[0];
    const versions = active?.versions;
    const crons = schedule?.schedules?.map(row => row.cron);
    const bindings = settings?.bindings;
    const correctDb = bindings?.some(b => b.name === "DB" && b.type === "d1" &&
      (b.id ?? b.database_id) === "94116b96-595c-421d-9357-0a681564deef");
    if (!active?.id || versions?.length !== 1 || versions[0].percentage !== 100 ||
        !versions[0].version_id || crons?.length !== 1 || crons[0] !== "*/5 * * * *" || !correctDb) {
      throw new Error("RUNNER_ASSIGNMENT_UNCERTAIN");
    }
    return { deployment:active.id, version:versions[0].version_id, cron:crons[0] };
  }

  async function readCompact() {
    const response = await cloudflare.request({ method:"POST", path:db, body:{ sql, params:bindings } });
    const result = response.result?.[0];
    if (!response.success || !result?.success || !result.meta?.served_by_primary ||
        result.meta.rows_written !== 0 || result.meta.changed_db !== false || result.results?.length !== 1) {
      throw new Error("D1_PRIMARY_READ_UNPROVEN");
    }
    const snapshot = Object.fromEntries(Object.entries(result.results[0]).map(([k, v]) => [k, JSON.parse(v)]));
    return { ...snapshot, read:{ rows:result.meta.rows_read, writes:0, changed:false, primary:true } };
  }

  function cursorEvidence(state) {
    if (!state?.checkpoint || state.revision < 31) return { status:"UNKNOWN" };
    const { cursor, done } = state.checkpoint;
    const mark = { revision:state.revision, lastSlot:state.slot, done:done === true };
    if (cursor === null && done === true) return { ...mark, status:"FINISHED" };
    try {
      const envelope = JSON.parse(cursor);
      const position = JSON.parse(envelope.cursor);
      const report = position.reports?.[position.index]?.reference;
      if (envelope.source !== safetyGate || envelope.mode !== "supplement" ||
          !Number.isInteger(position.offset) || position.offset < 0 ||
          !Number.isInteger(position.index) || position.index < 0 ||
          !/^Report-\d{4}-\d{1,2}$/u.test(report ?? "") || position.normalizedPrefixVersion !== 2) {
        return { ...mark, status:"UNKNOWN" };
      }
      return { ...mark, status:"POSITION_OBSERVED", report, index:position.index, offset:position.offset,
        normalizedPrefixVersion:position.normalizedPrefixVersion, restarted:envelope.restarted === true };
    } catch {
      return { ...mark, status:"UNKNOWN" };
    }
  }

  const [worker, compact] = await Promise.allSettled([workerEvidence(), readCompact()]);
  const result = { at:new Date(now).toISOString(), errorsSince:new Date(observationFrom).toISOString(),
    runner:worker.status === "fulfilled" ? worker.value : { status:"UNKNOWN", error:describeError(worker.reason) } };
  if (compact.status !== "fulfilled") {
    return { ...result, status:"UNKNOWN", error:describeError(compact.reason), officialParity:"UNKNOWN" };
  }
  const { control, leases, states, receipts, pending, safetyGateCoverage, read } = compact.value;
  const modeStatus = state => ({
    mode:state.mode, revision:state.revision, lastSlot:state.slot, lastAttempt:state.attempt, lastSuccess:state.success,
    errorInWindow:Date.parse(state.lastErrorAt) >= observationFrom && Date.parse(state.lastErrorAt) <= now
      ? { at:state.lastErrorAt, code:state.lastErrorCode } : null,
    errorsTotal:state.errorsTotal, scope:state.checkpoint?.scope ?? null, scopeComplete:state.checkpoint?.complete === true,
  });
  const pendingTruncated = pending.length === 101;
  const pendingSample = pending.slice(0, 100);
  const sourceEvidence = sources.map((source, i) => {
    const lease = leases.find(x => x.source === source);
    const sourceStates = states.filter(x => x.source === source);
    const recent = sourceStates.find(x => x.mode === "recent");
    const receipt = receipts.find(x => x.source === source);
    const enabled = control?.enabled === 1 && Boolean(control.mask & (1 << i));
    const integrity = !lease || lease.epoch !== control?.epoch || worker.status !== "fulfilled" ? "UNKNOWN"
      : lease.committing ? "UNKNOWN_OR_IN_FLIGHT"
      : lease.free ? "LEASE_FREE" : lease.expires > now ? "IN_FLIGHT" : "EXPIRED_LEASE";
    const latest = receipt?.latest;
    const matches = recent && latest?.source === source && latest.mode === "recent" &&
      latest.slot === recent.slot && latest.revision === recent.revision;
    const recentStatus = !matches || !enabled || integrity !== "LEASE_FREE" ? "UNKNOWN" :
      latest.status !== "COMMITTED" || latest.code !== null || latest.complete !== true ? "HOLD" : "COMMITTED_SCOPE";
    const sourcePending = pendingSample.filter(x => x.source === source);
    return { source, enabled, integrity, lease, recentStatus, recent:recent ? modeStatus(recent) : null,
      receipt:latest ?? null, lastCompleteReceipt24h:receipt?.lastComplete ?? null,
      recentErrorReceiptInWindow:receipt?.lastErrorInWindow ?? null, officialParity:"UNKNOWN",
      history:sourceStates.filter(x => x.mode !== "recent").map(modeStatus), pending:sourcePending };
  });
  const complete = row => row?.status === "active" && row.partial === 0;
  const controlComplete = complete(safetyGateCoverage.find(row => row.id === controlId));
  const active = tracked.filter(id => safetyGateCoverage.some(row => row.id === id && row.status === "active"));
  const detailed = active.filter(id => complete(safetyGateCoverage.find(row => row.id === id)));
  const cursor = cursorEvidence(states.find(x => x.source === safetyGate && x.mode === "supplement"));
  const coverageStatus = !controlComplete ? "UNKNOWN" : detailed.length === tracked.length ? "PASS" : "HOLD";
  return { ...result, status:control && worker.status === "fulfilled" ? "OBSERVED" : "UNKNOWN",
    control, read, pendingTruncated, sources:sourceEvidence, safetyGate: {
      coverageStatus, baseline:{ revision:31, offset:8, normalizedPrefixVersion:2 },
      controlId, controlComplete, active, complete:detailed,
      missing:tracked.filter(id => !active.includes(id)), incomplete:active.filter(id => !detailed.includes(id)), cursor,
    } };
}
