import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Result, type Result as BetterResult } from "better-result";
import { AgentProviderUnavailableError, type AgentProviderError } from "./local-agent-errors.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import type { ProviderTurnGate } from "./local-agent-provider-gate.js";
import type { LocalAgentProvider } from "./local-agent-profiles.js";
import type {
  LocalAgentDriver,
  LocalAgentRunInput,
  LocalAgentRunResult,
  LocalAgentRuntime,
} from "./local-agent-runtime.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { LocalAgentStore } from "./local-agent-store.js";
import type { SubagentsConfig } from "./local-agent-config.js";

const enabledProviders: SubagentsConfig = {
  enabled: true,
  instructions: "on-demand",
  providers: [
    { id: "codex", enabled: true },
    { id: "claude", enabled: true },
    { id: "pi", enabled: true },
  ],
};

class ImmediateRuntime implements LocalAgentRuntime {
  constructor(readonly provider: LocalAgentProvider) {}
  async run(input: LocalAgentRunInput): Promise<BetterResult<LocalAgentRunResult, AgentProviderError>> {
    return Result.ok({
      provider: this.provider,
      providerSessionId: "session_test",
      finalResponse: input.prompt,
      items: [],
    });
  }
  async releaseSession(): Promise<void> {}
  async close(): Promise<void> {}
  isAlive(): boolean { return true; }
}

function fakeDriver(provider: LocalAgentProvider, created: string[], label: string): LocalAgentDriver {
  return {
    provider,
    runtimeKey: () => `${provider}:shared`,
    createRuntime: async () => {
      created.push(label);
      return Result.ok(new ImmediateRuntime(provider));
    },
  };
}

test("manager gates real Codex start/continue turns and binds warm runtimes to generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "devspace-provider-gate-manager-"));
  const store = new LocalAgentStore(join(root, "state"));
  const created: string[] = [];
  const admissions: Array<{
    provider: LocalAgentProvider;
    agentId: string;
    turnId: number;
    status: string;
  }> = [];
  let currentGeneration = "1".repeat(64);
  const gate: ProviderTurnGate = {
    prepare: async (provider, agentId, turnId) => {
      admissions.push({ provider, agentId, turnId, status: store.getTurnById(turnId)?.status ?? "missing" });
      return Result.ok({
        driver: fakeDriver(provider, created, `${provider}:${currentGeneration}`),
        generation: currentGeneration,
      });
    },
  };
  const manager = new LocalAgentManager({
    store,
    drivers: [
      fakeDriver("codex", created, "base-codex"),
      fakeDriver("claude", created, "base-claude"),
      fakeDriver("pi", created, "pi"),
    ],
    pool: new LocalAgentRuntimePool(),
    loadProfiles: async () => [],
    subagents: enabledProviders,
    providerTurnGate: gate,
  });
  try {
    const started = unwrap(await manager.start({ target: "codex", prompt: "one", workspaceRoot: root }));
    await waitFor(() => unwrap(manager.get(started.id, { workspaceRoot: root })).status === "idle");
    unwrap(await manager.continue(started.id, "two", {}, { workspaceRoot: root }));
    await waitFor(() => unwrap(manager.get(started.id, { workspaceRoot: root })).status === "idle");
    assert.deepEqual(created, [`codex:${"1".repeat(64)}`], "same generation reuses the warm runtime");

    currentGeneration = "2".repeat(64);
    unwrap(await manager.continue(started.id, "three", {}, { workspaceRoot: root }));
    await waitFor(() => unwrap(manager.get(started.id, { workspaceRoot: root })).status === "idle");
    assert.deepEqual(created, [
      `codex:${"1".repeat(64)}`,
      `codex:${"2".repeat(64)}`,
    ]);
    assert.equal(admissions.length, 3);
    assert.equal(admissions.every((entry) => entry.status === "running"), true);

    const pi = unwrap(await manager.start({ target: "pi", prompt: "other", workspaceRoot: root }));
    await waitFor(() => unwrap(manager.get(pi.id, { workspaceRoot: root })).status === "idle");
    assert.equal(admissions.length, 3, "other providers do not enter the gate");
    assert.equal(created.at(-1), "pi");

    const claude = unwrap(await manager.start({ target: "claude", prompt: "claude", workspaceRoot: root }));
    await waitFor(() => unwrap(manager.get(claude.id, { workspaceRoot: root })).status === "idle");
    assert.equal(admissions.at(-1)?.provider, "claude");
    assert.equal(admissions.at(-1)?.status, "running");
    assert.equal(created.at(-1), `claude:${"2".repeat(64)}`);
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("manager persists a rejected gate as PROVIDER_UNAVAILABLE without entering the pool", async () => {
  const root = await mkdtemp(join(tmpdir(), "devspace-provider-gate-reject-"));
  const store = new LocalAgentStore(join(root, "state"));
  const created: string[] = [];
  const gate: ProviderTurnGate = {
    prepare: async (provider, agentId) => Result.err(new AgentProviderUnavailableError({
      code: "PROVIDER_UNAVAILABLE",
      provider,
      agentId,
      operation: "provider_gate",
      retryable: true,
      message: "Provider qualification blocked: provider_busy.",
    })),
  };
  const manager = new LocalAgentManager({
    store,
    drivers: [fakeDriver("codex", created, "base")],
    pool: new LocalAgentRuntimePool(),
    loadProfiles: async () => [],
    subagents: enabledProviders,
    providerTurnGate: gate,
  });
  try {
    const started = unwrap(await manager.start({ target: "codex", prompt: "blocked", workspaceRoot: root }));
    await waitFor(() => unwrap(manager.get(started.id, { workspaceRoot: root })).status === "error");
    const record = unwrap(manager.get(started.id, { workspaceRoot: root }));
    assert.equal(record.errorCode, "PROVIDER_UNAVAILABLE");
    assert.equal(record.errorRetryable, true);
    assert.deepEqual(created, []);
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

function unwrap<T, E>(result: BetterResult<T, E>): T {
  if (result.isErr()) throw result.error;
  return result.value;
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(check(), true, "condition did not become true before timeout");
}
