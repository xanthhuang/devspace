import assert from "node:assert/strict";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import {
  DurableJobManager,
  type ProcessProbeResult,
} from "./durable-jobs.js";
import { databasePath, openDatabase } from "./db/client.js";

test("durable job starts immediately, completes, and exposes logs and exit code", async (t) => {
  const fixture = managerFixture(t);
  const started = await fixture.manager.start(startInput(fixture.root, "printf 'line-one\\nline-two\\n'"));
  assert.match(started.id, /^job_[0-9a-f]{32}$/);
  assert.ok(started.status === "running" || started.status === "succeeded");
  await access(join(fixture.root, "devspace.sqlite"));
  await assert.rejects(access(join(fixture.root, "jobs", "jobs.sqlite")));

  const waited = await fixture.manager.wait(started.id, fixture.root, 5);
  assert.equal(waited.job.status, "succeeded");
  assert.equal(waited.job.exitCode, 0);
  assert.match(waited.tail, /line-one/);
  assert.match(waited.tail, /line-two/);
});

test("durable job works with the real POSIX process identity probe", async (t) => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "devspace-durable-real-probe-"));
  const manager = new DurableJobManager(root);
  t.after(async () => {
    manager.close();
    await rm(root, { recursive: true, force: true });
  });
  const started = await manager.start(startInput(root, "printf 'real-probe\\n'"));
  const waited = await manager.wait(started.id, root, 5);
  assert.equal(waited.job.status, "succeeded");
  assert.match(waited.tail, /real-probe/);
});

test("a new manager recovers a detached job from the main state DB and completion marker", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "devspace-durable-restart-"));
  const first = new DurableJobManager(root, { probeProcess: stableTestProbe });
  t.after(async () => rm(root, { recursive: true, force: true }));
  const started = await first.start(startInput(root, "sleep 0.15; printf 'survived\\n'"));
  first.close();

  const second = new DurableJobManager(root, { probeProcess: stableTestProbe });
  t.after(() => second.close());
  const recovered = await waitForTerminal(second, started.id, root);
  assert.equal(recovered.status, "succeeded");
  assert.equal(recovered.exitCode, 0);
  assert.match((await second.logs(started.id, root)).content, /survived/);
});

test("same request is atomic across managers, replayable, and conflicts fail before execution", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "devspace-durable-dedup-"));
  const first = new DurableJobManager(root, { probeProcess: stableTestProbe });
  const second = new DurableJobManager(root, { probeProcess: stableTestProbe });
  const effect = join(root, "effect.txt");
  t.after(async () => {
    first.close();
    second.close();
    await rm(root, { recursive: true, force: true });
  });
  const input = {
    ...startInput(root, `printf 'once\\n' >> '${effect}'`),
    requestId: "request-one",
    inputIdentity: "candidate-one",
  };

  const [left, right] = await Promise.all([first.start(input), second.start(input)]);
  assert.equal(left.id, right.id);
  const terminal = await waitForTerminal(first, left.id, root);
  assert.equal(terminal.status, "succeeded");
  assert.equal(await readFile(effect, "utf8"), "once\n");

  const replayed = await second.start(input);
  assert.equal(replayed.id, left.id);
  assert.equal(await readFile(effect, "utf8"), "once\n");
  await assert.rejects(
    second.start({ ...input, command: `printf 'twice\\n' >> '${effect}'` }),
    /DURABLE_JOB_REQUEST_CONFLICT/,
  );
  assert.equal(await readFile(effect, "utf8"), "once\n");

  const found = await second.list(root, { requestId: "request-one" });
  assert.equal(found.hasMore, false);
  assert.equal(found.jobs.length, 1);
  assert.equal(found.jobs[0]?.id, left.id);
  assert.equal(found.jobs[0]?.requestId, "request-one");
  assert.equal(found.jobs[0]?.inputIdentity, "candidate-one");
});

test("canonical root and cwd aliases converge while explicit env overrides participate in identity", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-durable-canonical-"));
  const workspace = join(stateDir, "workspace");
  const alias = join(stateDir, "workspace-alias");
  mkdirSync(workspace);
  symlinkSync(workspace, alias);
  const manager = new DurableJobManager(stateDir, { probeProcess: stableTestProbe });
  t.after(async () => {
    manager.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const first = await manager.start({
    ...startInput(workspace, "printf done"),
    requestId: "canonical-request",
    env: { EXPLICIT_VALUE: "one" },
  });
  const replay = await manager.start({
    ...startInput(alias, "printf done"),
    requestId: "canonical-request",
    env: { EXPLICIT_VALUE: "one" },
  });
  assert.equal(replay.id, first.id);
  await assert.rejects(
    manager.start({
      ...startInput(alias, "printf done"),
      requestId: "canonical-request",
      env: { EXPLICIT_VALUE: "two" },
    }),
    /DURABLE_JOB_REQUEST_CONFLICT/,
  );
});

test("schema 11 durable job data survives the coordination migration", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-durable-migration-"));
  const canonicalStateDir = realpathSync.native(stateDir);
  t.after(async () => rm(stateDir, { recursive: true, force: true }));
  const initialized = openDatabase(stateDir);
  initialized.sqlite.prepare(`
    insert into durable_jobs (
      id, workspace_id, workspace_root, command, working_directory,
      status, log_path, marker_path, created_at, started_at, ended_at,
      max_runtime_seconds
    ) values ('job_legacy', 'workspace-legacy', ?, 'printf legacy', ?,
      'succeeded', ?, ?, 1, 1, 2, 60)
  `).run(
    canonicalStateDir,
    canonicalStateDir,
    join(canonicalStateDir, "legacy.log"),
    join(canonicalStateDir, "legacy.exit"),
  );
  initialized.sqlite.exec(`
    drop index durable_jobs_root_request_idx;
    drop index durable_jobs_root_created_idx;
    alter table durable_jobs drop column request_id;
    alter table durable_jobs drop column input_identity;
    alter table durable_jobs drop column payload_fingerprint;
    delete from devspace_schema_migrations where version = 12;
  `);
  initialized.close();

  const manager = new DurableJobManager(stateDir, { probeProcess: stableTestProbe });
  const listed = await manager.list(stateDir);
  assert.equal(listed.jobs.some((job) => job.id === "job_legacy"), true);
  manager.close();
  const migrated = new Database(databasePath(stateDir), { readonly: true });
  const migration = migrated.prepare(
    "select name from devspace_schema_migrations where version = 12",
  ).get() as { name: string };
  assert.equal(migration.name, "durable-job-coordination");
  const columns = migrated.prepare("pragma table_info(durable_jobs)").all() as Array<{ name: string }>;
  assert.ok(columns.some(({ name }) => name === "request_id"));
  assert.equal(
    (migrated.prepare("select count(*) as count from durable_jobs where id = 'job_legacy'").get() as { count: number }).count,
    1,
  );
  migrated.close();
});

test("request scope stays per canonical root and legacy unkeyed starts remain distinct", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-durable-scope-"));
  const leftRoot = join(stateDir, "left");
  const rightRoot = join(stateDir, "right");
  mkdirSync(leftRoot);
  mkdirSync(rightRoot);
  const manager = new DurableJobManager(stateDir, { probeProcess: stableTestProbe });
  t.after(async () => {
    manager.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const left = await manager.start({ ...startInput(leftRoot, "printf left"), requestId: "shared" });
  const right = await manager.start({ ...startInput(rightRoot, "printf right"), requestId: "shared" });
  assert.notEqual(left.id, right.id);
  const unkeyedOne = await manager.start(startInput(leftRoot, "printf legacy"));
  const unkeyedTwo = await manager.start(startInput(leftRoot, "printf legacy"));
  assert.notEqual(unkeyedOne.id, unkeyedTwo.id);
  const page = await manager.list(leftRoot, { limit: 1 });
  assert.equal(page.jobs.length, 1);
  assert.equal(page.hasMore, true);
});

test("list filters persisted status before and after explicit completion reconciliation", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-durable-list-snapshot-"));
  const canonicalRoot = realpathSync.native(stateDir);
  const foreignRoot = join(canonicalRoot, "foreign");
  mkdirSync(foreignRoot);
  const manager = new DurableJobManager(stateDir, {
    probeProcess: (pid) => pid === 301 ? { state: "gone" } : stableTestProbe(pid),
  });
  t.after(async () => {
    manager.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const now = Date.now();
  const completedMarker = join(canonicalRoot, "completed.exit");
  const foreignMarker = join(canonicalRoot, "foreign.exit");
  await writeFile(completedMarker, JSON.stringify({ exitCode: 0, signal: null, endedAt: now }));
  await writeFile(foreignMarker, JSON.stringify({ exitCode: 0, signal: null, endedAt: now }));
  const database = new Database(databasePath(stateDir));
  insertTestRunningJob(database, {
    id: "job_completed_newest",
    workspaceRoot: canonicalRoot,
    markerPath: completedMarker,
    pid: 301,
    createdAt: now,
    startedAt: now,
  });
  insertTestRunningJob(database, {
    id: "job_running_beyond_old_limit",
    workspaceRoot: canonicalRoot,
    markerPath: join(canonicalRoot, "running-newer.exit"),
    pid: 302,
    createdAt: now - 1,
    startedAt: now,
  });
  insertTestRunningJob(database, {
    id: "job_running_has_more",
    workspaceRoot: canonicalRoot,
    markerPath: join(canonicalRoot, "running-older.exit"),
    pid: 303,
    createdAt: now - 2,
    startedAt: now,
  });
  insertTestRunningJob(database, {
    id: "job_foreign_completed",
    workspaceRoot: foreignRoot,
    markerPath: foreignMarker,
    pid: 401,
    createdAt: now + 1,
    startedAt: now,
  });
  t.after(() => database.close());
  const snapshot = () => database.prepare("select * from durable_jobs order by id").all();
  const before = snapshot();
  const version = database.pragma("data_version", { simple: true });
  assert.deepEqual(await manager.list(stateDir, { status: "succeeded" }), { jobs: [], hasMore: false });
  const pending = await manager.list(stateDir, { status: "running", limit: 1 });
  assert.equal(pending.hasMore, true);
  assert.equal(pending.jobs[0]?.id, "job_completed_newest");
  assert.equal(pending.jobs[0]?.status, "running");
  assert.equal(pending.jobs[0]?.processObservation.state, "gone");
  assert.deepEqual(snapshot(), before);
  assert.equal(database.pragma("data_version", { simple: true }), version);
  assert.deepEqual(readdirSync(join(stateDir, "jobs", "meta")), []);

  const completed = await manager.status("job_completed_newest", canonicalRoot);
  assert.equal(completed.status, "succeeded");
  assert.equal(completed.exitCode, 0);
  const succeeded = await manager.list(canonicalRoot, { status: "succeeded", limit: 1 });
  assert.deepEqual(succeeded.jobs.map(({ id }) => id), ["job_completed_newest"]);
  assert.equal(succeeded.hasMore, false);
  assert.equal(succeeded.jobs[0]?.processObservation.state, "terminal");

  const running = await manager.list(canonicalRoot, { status: "running", limit: 1 });
  assert.deepEqual(running.jobs.map(({ id }) => id), ["job_running_beyond_old_limit"]);
  assert.equal(running.jobs[0]?.status, "running");
  assert.equal(running.hasMore, true);

  const foreign = database.prepare("select status from durable_jobs where id = ?")
    .get("job_foreign_completed") as { status: string };
  assert.equal(foreign.status, "running");
});

test("listing expired and unstarted jobs cannot release, signal or update them", async (t) => {
  const signals: NodeJS.Signals[] = [];
  const { root, manager } = managerFixture(t, {
    signalProcessGroup: (_, signal) => {
      signals.push(signal);
      throw new Error("synthetic signal failure");
    },
  });
  const database = new Database(databasePath(root));
  t.after(() => database.close());
  for (const [id, pid] of [["expired", 501], ["unstarted", 502]] as const) {
    insertTestRunningJob(database, {
      id, pid, workspaceRoot: realpathSync.native(root), markerPath: join(root, id + ".exit"),
      createdAt: 1, startedAt: 1, maxRuntimeSeconds: 1,
    });
  }
  database.prepare(`update durable_jobs set started_at = null, pid = null, pgid = null,
    process_identity = null where id = 'unstarted'`).run();
  const version = database.pragma("data_version", { simple: true });
  const listed = await manager.list(root);
  assert.deepEqual(listed.jobs.map(job => [job.id, job.status, job.processObservation.state]), [
    ["unstarted", "running", "not_started"],
    ["expired", "running", "alive"],
  ]);
  assert.equal(database.pragma("data_version", { simple: true }), version);
  assert.deepEqual(readdirSync(join(root, "jobs", "meta")), []);
  assert.deepEqual(signals, []);

  const expired = await manager.status("expired", root);
  assert.match(expired.error ?? "", /synthetic signal failure/);
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.deepEqual(readdirSync(join(root, "jobs", "meta")), ["expired.launch"]);
});

test("deadline enforcement returns the latest unknown process observation", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-durable-deadline-observation-"));
  let probes = 0;
  let signals = 0;
  const manager = new DurableJobManager(stateDir, {
    probeProcess: (pid) => {
      probes += 1;
      return probes === 1
        ? aliveIdentity(pid, "test-process-start")
        : { state: "unknown", error: "fixture probe unavailable" };
    },
    signalProcessGroup: () => { signals += 1; },
  });
  t.after(async () => {
    manager.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const canonicalRoot = realpathSync.native(stateDir);
  const database = new Database(databasePath(stateDir));
  insertTestRunningJob(database, {
    id: "job_over_deadline",
    workspaceRoot: canonicalRoot,
    markerPath: join(canonicalRoot, "missing.exit"),
    pid: 501,
    createdAt: 1,
    startedAt: 1,
    maxRuntimeSeconds: 1,
  });
  database.close();

  const job = await manager.status("job_over_deadline", canonicalRoot);
  assert.equal(job.status, "running");
  assert.equal(job.processObservation.state, "unknown");
  assert.equal(job.processObservation.error, "fixture probe unavailable");
  assert.ok(job.processObservation.checkedAt > 0);
  assert.equal(probes, 2);
  assert.equal(signals, 0);
});

test("mismatched process identity fails closed and sends no signal", async (t) => {
  let mismatch = false;
  const signals: string[] = [];
  const fixture = managerFixture(t, {
    probeProcess: (pid) => aliveIdentity(pid, mismatch ? "different" : "original"),
    signalProcessGroup: (_pgid, signal) => signals.push(signal),
  });
  const started = await fixture.manager.start(startInput(fixture.root, "sleep 0.2"));
  mismatch = true;

  const cancelled = await fixture.manager.cancel(started.id, fixture.root);
  assert.equal(cancelled.cancelled, false);
  assert.equal(cancelled.job.status, "failed");
  assert.equal(cancelled.job.processObservation.state, "gone");
  assert.deepEqual(signals, []);
});

test("job access is scoped to canonical root but independent of workspace id", async (t) => {
  let mismatch = false;
  const fixture = managerFixture(t, {
    probeProcess: (pid) => aliveIdentity(pid, mismatch ? "different" : "original"),
  });
  const started = await fixture.manager.start({
    ...startInput(fixture.root, "sleep 0.3"),
    workspaceId: "workspace-original",
  });
  assert.equal((await fixture.manager.status(started.id, fixture.root)).id, started.id);
  mismatch = true;
  await assert.rejects(
    fixture.manager.status(started.id, join(fixture.root, "other")),
    /not found for this workspace root/,
  );
  // Authorization must happen before reconciliation because reconcile can
  // mutate state or enforce a runtime limit. A foreign root must not be able
  // to turn a healthy job into failed state merely by knowing its id.
  mismatch = false;
  assert.equal((await fixture.manager.status(started.id, fixture.root)).status, "running");
  await fixture.manager.wait(started.id, fixture.root, 1);
});

test("cancel reports cancelled only after a signalled process is verified gone", async (t) => {
  let gone = false;
  const fixture = managerFixture(t, {
    probeProcess: (pid) => gone ? { state: "gone" } : aliveIdentity(pid, "stable"),
    signalProcessGroup: () => { gone = true; },
    terminationGraceMs: 1,
  });
  const started = await fixture.manager.start(startInput(fixture.root, "sleep 0.2"));
  const result = await fixture.manager.cancel(started.id, fixture.root);
  assert.equal(result.cancelled, true);
  assert.equal(result.job.status, "cancelled");
  assert.ok(result.job.cancellationSignalSentAt);
  assert.ok(result.job.cancellationVerifiedAt);
});

test("real POSIX cancellation writes a valid signal completion marker", async (t) => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "devspace-durable-signal-marker-"));
  const manager = new DurableJobManager(root);
  t.after(async () => {
    manager.close();
    await rm(root, { recursive: true, force: true });
  });
  const started = await manager.start(startInput(root, "sleep 30"));
  const cancelled = await manager.cancel(started.id, root);
  assert.equal(cancelled.cancelled, true);
  const markerPath = join(root, "jobs", "meta", `${started.id}.exit`);
  const markerText = await waitForFile(markerPath);
  const marker = JSON.parse(markerText) as { exitCode: number; signal: string | null; endedAt: number };
  assert.equal(marker.exitCode, 143);
  assert.equal(marker.signal, "SIGTERM");
  assert.ok(Number.isFinite(marker.endedAt));
});

test("signal failure and unknown identity never report cancelled", async (t) => {
  await t.test("signal failure", async (nested) => {
    const fixture = managerFixture(nested, {
      probeProcess: (pid) => aliveIdentity(pid, "stable"),
      signalProcessGroup: () => { throw new Error("denied"); },
    });
    const started = await fixture.manager.start(startInput(fixture.root, "sleep 0.2"));
    const result = await fixture.manager.cancel(started.id, fixture.root);
    assert.equal(result.cancelled, false);
    assert.notEqual(result.job.status, "cancelled");
    assert.match(result.error ?? "", /not confirmed/);
  });

  await t.test("unknown identity", async (nested) => {
    let unknown = false;
    let signals = 0;
    const fixture = managerFixture(nested, {
      probeProcess: (pid) => unknown
        ? { state: "unknown", error: "probe unavailable" }
        : aliveIdentity(pid, "stable"),
      signalProcessGroup: () => { signals += 1; },
    });
    const started = await fixture.manager.start(startInput(fixture.root, "sleep 0.2"));
    unknown = true;
    const result = await fixture.manager.cancel(started.id, fixture.root);
    assert.equal(result.cancelled, false);
    assert.notEqual(result.job.status, "cancelled");
    assert.equal(signals, 0);
    assert.equal(result.job.processObservation.state, "unknown");
    assert.match(result.job.processObservation.error ?? "", /probe unavailable/);
    assert.ok(result.job.processObservation.checkedAt > 0);
  });
});

test("job_wait wakes on completion event without a polling interval", async (t) => {
  const fixture = managerFixture(t);
  const completionTimePath = join(fixture.root, "completed-at");
  const started = await fixture.manager.start(startInput(
    fixture.root,
    `sleep 0.15; node -e "require('node:fs').writeFileSync('${completionTimePath}', String(Date.now()))"`,
  ));
  const waited = await fixture.manager.wait(started.id, fixture.root, 5);
  const completionTime = Number(await readFile(completionTimePath, "utf8"));
  assert.equal(waited.job.status, "succeeded");
  assert.ok(Date.now() - completionTime < 100, `wait woke ${Date.now() - completionTime}ms after completion`);
});

test("byte-offset log pagination preserves every byte including blank lines", async (t) => {
  const fixture = managerFixture(t);
  const expected = "\nvisible\n\nlast\n";
  const started = await fixture.manager.start(startInput(fixture.root, `printf '${expected.replaceAll("\n", "\\n")}'`));
  await fixture.manager.wait(started.id, fixture.root, 5);
  let offset = 0;
  let collected = "";
  do {
    const page = await fixture.manager.logs(started.id, fixture.root, { offset, maxBytes: 3 });
    collected += page.content;
    offset = page.nextOffset;
    if (!page.hasMore) break;
  } while (true);
  assert.equal(collected, expected);
});

test("Windows durable job start fails explicitly as unsupported", async (t) => {
  const fixture = managerFixture(t, { platform: "win32" });
  await assert.rejects(
    fixture.manager.start(startInput(fixture.root, "echo no")),
    /not supported on Windows yet/,
  );
});

test("closing during startup reconciliation does not emit an unhandled rejection", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "devspace-durable-close-race-"));
  const first = new DurableJobManager(root, { probeProcess: stableTestProbe });
  const started = await first.start(startInput(root, "sleep 0.3"));
  first.close();

  let rejectProbe!: (error: Error) => void;
  let markProbeStarted!: () => void;
  const probeStarted = new Promise<void>((resolve) => {
    markProbeStarted = resolve;
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const second = new DurableJobManager(root, {
    probeProcess: () => {
      markProbeStarted();
      return new Promise<ProcessProbeResult>((_resolve, reject) => {
        rejectProbe = reject;
      });
    },
  });
  await probeStarted;
  second.close();
  rejectProbe(new Error("probe closed during reconciliation"));
  await new Promise((resolve) => setTimeout(resolve, 25));
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);

  const cleanup = new DurableJobManager(root, { probeProcess: () => ({ state: "gone" }) });
  await cleanup.status(started.id, root).catch(() => undefined);
  cleanup.close();
  await rm(root, { recursive: true, force: true });
  t.after(() => process.off("unhandledRejection", onUnhandled));
});

function managerFixture(
  t: TestContext,
  options: ConstructorParameters<typeof DurableJobManager>[1] = {},
): { root: string; manager: DurableJobManager } {
  const root = mkdtempSync(join(tmpdir(), "devspace-durable-test-"));
  const manager = new DurableJobManager(root, {
    probeProcess: stableTestProbe,
    ...options,
  });
  t.after(async () => {
    manager.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, manager };
}

function startInput(root: string, command: string) {
  return {
    workspaceId: "workspace-test",
    workspaceRoot: root,
    command,
    workingDirectory: root,
  };
}

function aliveIdentity(pid: number, startSignature: string): ProcessProbeResult {
  return { state: "alive", identity: { pid, pgid: pid, startSignature } };
}

function stableTestProbe(pid: number): ProcessProbeResult {
  return aliveIdentity(pid, "test-process-start");
}

function insertTestRunningJob(
  database: Database.Database,
  input: {
    id: string;
    workspaceRoot: string;
    markerPath: string;
    pid: number;
    createdAt: number;
    startedAt: number;
    maxRuntimeSeconds?: number;
  },
): void {
  database.prepare(`
    insert into durable_jobs (
      id, workspace_id, workspace_root, command, working_directory,
      pid, pgid, process_identity, status, log_path, marker_path,
      created_at, started_at, max_runtime_seconds
    ) values (?, 'workspace-test', ?, 'test command', ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)
  `).run(
    input.id,
    input.workspaceRoot,
    input.workspaceRoot,
    input.pid,
    input.pid,
    JSON.stringify({ pid: input.pid, pgid: input.pid, startSignature: "test-process-start" }),
    join(input.workspaceRoot, `${input.id}.log`),
    input.markerPath,
    input.createdAt,
    input.startedAt,
    input.maxRuntimeSeconds ?? 86_400,
  );
}

async function waitForTerminal(
  manager: DurableJobManager,
  jobId: string,
  workspaceRoot: string,
): Promise<Awaited<ReturnType<DurableJobManager["status"]>>> {
  const deadline = Date.now() + 2_000;
  let job = await manager.status(jobId, workspaceRoot);
  while (job.status === "running" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    job = await manager.status(jobId, workspaceRoot);
  }
  return job;
}

async function waitForFile(path: string): Promise<string> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${path}.`);
}
