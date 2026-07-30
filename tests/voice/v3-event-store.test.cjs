const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
if (!process.versions.electron) {
  const { spawnSync } = require("child_process");
  const electronPath = require("electron");
  const child = spawnSync(electronPath, [__filename], {
    stdio: "inherit",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  process.exit(child.status ?? 1);
}
const Database = require("better-sqlite3");
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { runMigrations } = loadTs("src/main/agent/db/migrate.ts");
const {
  canonicalSessionJson,
  materializeNewSessionEvent,
} = loadTs("src/main/agent/session-v3/events.ts");
const {
  initialSessionProjection,
  SESSION_PROJECTOR_VERSION,
} = loadTs("src/main/agent/session-v3/state.ts");
const {
  replaySessionEvents,
} = loadTs("src/main/agent/session-v3/projector.ts");
const {
  SqliteSessionEventStore,
  hashSessionSnapshotState,
} = loadTs("src/main/agent/session-v3/event-store.ts");

const SESSION_ID = "session-store-1";
const dbPath = path.join(
  os.tmpdir(),
  `foxy-v3-event-store-${randomUUID()}.db`,
);
let db;

function cleanup() {
  if (db && db.open) db.close();
  db = null;
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

function event({
  eventId,
  idempotencyKey,
  kind,
  actor = "session",
  privacyClass = "metadata",
  payload = {},
  monotonicMs,
  occurredAt,
}) {
  return materializeNewSessionEvent({
    eventId,
    sessionId: SESSION_ID,
    idempotencyKey,
    traceId: "trace-store-1",
    policyVersion: "policy-v1",
    monotonicMs,
    occurredAt,
    proposal: { kind, actor, privacyClass, payload },
  });
}

async function collect(iterable) {
  const items = [];
  for await (const item of iterable) items.push(item);
  return items;
}

async function rejects(promiseFactory, pattern, message) {
  try {
    await promiseFactory();
    ok(false, message);
  } catch (error) {
    ok(pattern.test(String(error && error.message)), message);
  }
}

(async () => {
  try {
    db = new Database(dbPath);
    let migration = runMigrations(db);
    eq(migration, { from: 0, to: 5, applied: [1, 2, 3, 4, 5] }, "fresh database applies additive V3 migrations");
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND name IN (
             'agent_sessions', 'session_events',
             'session_snapshots', 'effect_journal'
           )
         ORDER BY name`,
      )
      .all()
      .map((row) => row.name);
    eq(
      tables,
      [
        "agent_sessions",
        "effect_journal",
        "session_events",
        "session_snapshots",
      ],
      "event-store foundation tables remain intact after later additive migrations",
    );
    eq(
      runMigrations(db),
      { from: 5, to: 5, applied: [] },
      "latest additive migrations are idempotent",
    );

    const integrityIssues = [];
    let store = new SqliteSessionEventStore(db, {
      onIntegrityIssue: (issue) => integrityIssues.push(issue),
    });
    const created = await store.createSession({
      id: SESSION_ID,
      policySnapshotId: "policy-snapshot-1",
      projectorVersion: SESSION_PROJECTOR_VERSION,
      createdAt: 1_700_000_000_000,
    });
    eq(created.lifecycle, "new", "session row begins before canonical open event");
    eq(created.lastOffset, 0, "new session begins at offset zero");
    eq(
      await store.createSession({
        id: SESSION_ID,
        policySnapshotId: "policy-snapshot-1",
        projectorVersion: SESSION_PROJECTOR_VERSION,
        createdAt: 1_700_000_000_000,
      }),
      created,
      "identical session creation is idempotent",
    );

    const opened = event({
      eventId: "event-open",
      idempotencyKey: "command-open:0",
      kind: "session.opened",
      payload: { listeningMode: "continuous", privacyMode: "engaged" },
      monotonicMs: 10,
      occurredAt: 1_700_000_000_010,
    });
    const captureEffect = {
      effectId: "effect-capture-start",
      kind: "device.start_capture",
      inputHash: "b".repeat(64),
      deadlineAt: 1_700_000_005_000,
    };
    let appended = await store.append(SESSION_ID, 0, [opened], [captureEffect]);
    eq(appended.lastOffset, 1, "first append allocates offset one");
    eq(appended.events[0].sessionOffset, 1, "stored event exposes allocated offset");
    eq(appended.effects[0].state, "requested", "effect intent is journaled as requested");
    ok(!appended.deduplicated, "first append is not a duplicate");
    const openSession = await store.getSession(SESSION_ID);
    eq(openSession.lifecycle, "open", "session lifecycle follows canonical open event");
    eq(openSession.lastOffset, 1, "session row advances with event transaction");

    appended = await store.append(SESSION_ID, 0, [opened], [captureEffect]);
    ok(appended.deduplicated, "exact command retry returns canonical rows");
    eq(appended.events[0].sessionOffset, 1, "retry does not allocate another offset");
    eq(
      db.prepare("SELECT COUNT(*) AS n FROM session_events").get().n,
      1,
      "retry does not duplicate event row",
    );
    eq(
      db.prepare("SELECT COUNT(*) AS n FROM effect_journal").get().n,
      1,
      "retry does not duplicate effect intent",
    );

    const conflictingOpen = event({
      eventId: "event-open-conflict",
      idempotencyKey: "command-open:0",
      kind: "session.opened",
      payload: { listeningMode: "continuous", privacyMode: "muted" },
      monotonicMs: 10,
      occurredAt: 1_700_000_000_010,
    });
    await rejects(
      () => store.append(SESSION_ID, 1, [conflictingOpen]),
      /idempotency conflict/,
      "same idempotency key with changed payload is rejected",
    );

    const captureStarted = event({
      eventId: "event-capture-started",
      idempotencyKey: "command-capture:0",
      kind: "media.capture_started",
      actor: "renderer",
      payload: { deviceEpoch: 1, sourceSample: 0 },
      monotonicMs: 20,
      occurredAt: 1_700_000_000_020,
    });
    await rejects(
      () => store.append(SESSION_ID, 0, [captureStarted]),
      /offset mismatch/,
      "optimistic concurrency rejects a stale writer",
    );
    eq(
      (await store.getSession(SESSION_ID)).lastOffset,
      1,
      "failed optimistic append changes no session state",
    );

    await rejects(
      () =>
        store.append(SESSION_ID, 1, [captureStarted], [
          { ...captureEffect, inputHash: "c".repeat(64) },
        ]),
      /idempotency conflict/,
      "new event cannot reuse an existing effect identity",
    );
    eq(
      db
        .prepare("SELECT COUNT(*) AS n FROM session_events WHERE event_id = ?")
        .get("event-capture-started").n,
      0,
      "effect conflict rolls back the event append atomically",
    );

    appended = await store.append(SESSION_ID, 1, [captureStarted]);
    eq(appended.lastOffset, 2, "second canonical event advances exactly once");
    const regressed = event({
      eventId: "event-regressed",
      idempotencyKey: "command-regressed:0",
      kind: "policy.snapshotted",
      payload: { policySnapshotId: "policy-snapshot-1" },
      monotonicMs: 15,
      occurredAt: 1_700_000_000_025,
    });
    await rejects(
      () => store.append(SESSION_ID, 2, [regressed]),
      /monotonic time regressed/,
      "canonical store rejects monotonic regression before append",
    );
    const events = await collect(store.read(SESSION_ID));
    eq(
      events.map((item) => item.sessionOffset),
      [1, 2],
      "event read is contiguous and ordered",
    );
    const projection = replaySessionEvents(SESSION_ID, events);
    eq(projection.capture, "live", "persisted events replay into the pure projection");

    const snapshot = {
      sessionId: SESSION_ID,
      throughOffset: projection.lastOffset,
      projectorVersion: SESSION_PROJECTOR_VERSION,
      state: projection,
      stateHash: hashSessionSnapshotState(projection),
      createdAt: 1_700_000_000_030,
    };
    await store.saveSnapshot(snapshot);
    eq(
      await store.loadLatestSnapshot(
        SESSION_ID,
        SESSION_PROJECTOR_VERSION,
      ),
      {
        ...snapshot,
        state: JSON.parse(canonicalSessionJson(projection)),
      },
      "valid snapshot round-trips in canonical form as a replay cache",
    );
    db.prepare(
      "UPDATE session_snapshots SET state_json = ? WHERE session_id = ?",
    ).run('{"tampered":true}', SESSION_ID);
    eq(
      await store.loadLatestSnapshot(
        SESSION_ID,
        SESSION_PROJECTOR_VERSION,
      ),
      null,
      "corrupt snapshot is ignored rather than treated as canonical",
    );
    eq(integrityIssues.length, 1, "snapshot corruption is observable");
    await store.saveSnapshot(snapshot);

    db.close();
    db = new Database(dbPath);
    migration = runMigrations(db);
    eq(
      migration,
      { from: 5, to: 5, applied: [] },
      "reopen after simulated process stop needs no migration repair",
    );
    store = new SqliteSessionEventStore(db);
    const recovered = await store.listRecoverableSessions();
    eq(
      recovered.map((item) => item.id),
      [SESSION_ID],
      "open session is discoverable for actor recovery",
    );
    const recoveredEvents = await collect(store.read(SESSION_ID));
    eq(
      replaySessionEvents(SESSION_ID, recoveredEvents),
      projection,
      "canonical state survives close and reopen",
    );

    let effects = await store.listNonterminalEffects(SESSION_ID);
    eq(effects.map((item) => item.state), ["requested"], "requested effect is recoverable");
    effects[0] = await store.markEffectStarted(
      "effect-capture-start",
      1_700_000_000_040,
    );
    eq(effects[0].state, "running", "effect claim is durable");
    effects[0] = await store.requestEffectCancellation(
      "effect-capture-start",
      1_700_000_000_050,
    );
    eq(effects[0].state, "cancel_requested", "effect cancellation request is durable");
    effects[0] = await store.finishEffect({
      effectId: "effect-capture-start",
      state: "canceled",
      finishedAt: 1_700_000_000_060,
      outcomeCategory: "aborted",
    });
    eq(effects[0].state, "canceled", "terminal effect result is durable");
    eq(
      (
        await store.finishEffect({
          effectId: "effect-capture-start",
          state: "canceled",
          finishedAt: 1_700_000_000_060,
          outcomeCategory: "aborted",
        })
      ).state,
      "canceled",
      "identical terminal result retry is idempotent",
    );
    await rejects(
      () =>
        store.finishEffect({
          effectId: "effect-capture-start",
          state: "canceled",
          finishedAt: 1_700_000_000_060,
          outcomeCategory: "different_result",
        }),
      /idempotency conflict/,
      "conflicting terminal result retry is rejected",
    );
    eq(
      await store.listNonterminalEffects(SESSION_ID),
      [],
      "terminal effect leaves the recovery set",
    );
    await rejects(
      () =>
        store.markEffectStarted(
          "effect-capture-start",
          1_700_000_000_070,
        ),
      /Invalid V3 effect transition/,
      "terminal effect cannot restart",
    );

    db.prepare(
      "UPDATE session_events SET payload_json = ? WHERE event_id = ?",
    ).run('{"privacyMode":"muted"}', "event-open");
    await rejects(
      () => collect(store.read(SESSION_ID)),
      /payload hash mismatch/,
      "corrupt canonical event stops recovery instead of being skipped",
    );

    cleanup();
    report("v3-event-store");
  } finally {
    cleanup();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
