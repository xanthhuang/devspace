import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Result } from "better-result";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { localAgentProviderConfigRevision } from "./local-agent-config.js";
import { LocalAgentDaemon } from "./local-agent-daemon.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "replay-")));
const stateDir = join(root, "state");
const env = writeTestDevspaceConfig(root, {
  storage: { stateDir },
  workspaces: { allowedRoots: [root] },
  subagents: { enabled: true, instructions: "on-demand", providers: [{ id: "codex", enabled: true }] },
});
const { subagents } = loadConfig(env);
const calls: string[] = [];
let release!: () => void;
const hold = new Promise<void>((resolve) => { release = resolve; });

function setup() {
  const store = new LocalAgentStore(stateDir);
  const manager = new LocalAgentManager({
    store, subagents, allowedRoots: [root], pool: new LocalAgentRuntimePool(),
    loadProfiles: async () => [],
    drivers: [{
      provider: "codex",
      runtimeKey: ({ agentId }) => agentId,
      createRuntime: async () => Result.ok({
        provider: "codex" as const,
        async run({ prompt }) {
          calls.push(prompt);
          await hold;
          return Result.ok({ provider: "codex" as const, providerSessionId: "fake", finalResponse: prompt, items: [] });
        },
        isAlive: () => true,
        close: async () => release(),
        releaseSession: async () => {},
      }),
    }],
  });
  const daemon = new LocalAgentDaemon({
    stateDir, manager, configRevision: localAgentProviderConfigRevision(subagents),
  });
  return { store, manager, daemon };
}

async function cli(...args: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./cli.ts", import.meta.url)),
    "agents", ...args, "--json",
  ], { cwd: root, env: { ...env, PATH: process.env.PATH, HOME: root }, timeout: 15000 });
  return JSON.parse(stdout);
}

const scope = { workspaceRoot: root };
const input = { ...scope, target: "codex", prompt: "private prompt", requestId: "private key" };
const run = () => cli("run", input.target, "--request-id", input.requestId, input.prompt);
let { store, manager, daemon } = setup();
try {
  await daemon.start();
  const [a, b] = await Promise.all([manager.start(input), manager.start(input)]);
  if (a.isErr()) throw a.error;
  if (b.isErr()) throw b.error;
  assert.equal(a.value.id, b.value.id);
  assert.notEqual(a.value.replayed, b.value.replayed);
  const { id, turnId } = a.value;
  assert.deepEqual(await run(), { id, turnId, replayed: true, status: "running" });
  assert.deepEqual(calls, [input.prompt]);
  assert.equal(store.list().length, 1);
  for (const change of [{ prompt: "other" }, { target: "other" }, { model: "x" }, { effort: "high" }, { writeMode: "read_only" as const }]) {
    const result = await manager.start({ ...input, ...change });
    assert.ok(result.isErr() && result.error.code === "AGENT_CONFLICT" && !result.error.retryable);
  }
  const mismatch = await manager.start({ ...input, workspaceId: "other" });
  assert.ok(mismatch.isErr() && mismatch.error.code === "WORKSPACE_MISMATCH");
  const collision = await manager.continue(id, input.prompt, input, scope);
  assert.ok(collision.isErr() && collision.error.code === "AGENT_CONFLICT");
  release();
  await manager.wait([id], scope);
  const follow = () => cli("continue", id, "--request-id=follow", "--model", "new", "next");
  const replies = await Promise.all([follow(), follow()]);
  assert.equal(replies[0].turnId, replies[1].turnId);
  assert.notEqual(replies[0].turnId, turnId);
  assert.notEqual(replies[0].replayed, replies[1].replayed);
  await manager.wait([id], scope);
  assert.equal(store.listTurns(id).length, 2);
  await daemon.close();
  ({ store, manager, daemon } = setup());
  await daemon.start();
  assert.deepEqual(await run(), { id, turnId, replayed: true, status: "completed" });
  assert.deepEqual(await follow(), { id, turnId: replies[0].turnId, replayed: true, status: "completed" });
  const original = await manager.start(input);
  assert.ok(original.isOk() && original.value.latestResponse === input.prompt);
  assert.deepEqual(calls, [input.prompt, "next"]);
  const db = openDatabase(stateDir);
  try {
    const rows = db.sqlite.prepare("select * from local_agent_requests").all();
    assert.equal(rows.length, 2);
    assert.doesNotMatch(JSON.stringify(rows), /private prompt|private key/);
    db.sqlite.exec("create trigger reject_claim before insert on local_agent_requests begin select raise(abort, 'test'); end");
    const rejected = await manager.start({ ...input, requestId: "rollback" });
    assert.ok(rejected.isErr() && rejected.error.code === "AGENT_STORE_ERROR");
    assert.equal(store.list().length, 1);
    assert.equal(calls.length, 2);
    db.sqlite.exec("drop trigger reject_claim");
  } finally {
    db.close();
  }
  for (const change of [{ requestId: "new" }, { requestId: undefined }, { requestId: undefined }, { workspaceRoot: stateDir }]) {
    const fresh = await manager.start({ ...input, ...change });
    assert.ok(fresh.isOk() && fresh.value.id !== id);
    await manager.wait([fresh.value.id], fresh.value);
  }
  assert.equal(calls.length, 6);
} finally {
  release();
  await daemon.close();
  await rm(root, { recursive: true, force: true });
}
