import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import test from "node:test";
import { createProviderTurnGate } from "./local-agent-provider-gate.js";
import type { SubagentsConfig } from "./local-agent-config.js";

const generation = "a".repeat(64);
const executable = await realpath(process.execPath);
const subagents: SubagentsConfig = {
  enabled: true,
  instructions: "on-demand",
  providers: [
    { id: "codex", enabled: true, command: process.execPath },
    { id: "claude", enabled: true, command: process.execPath },
  ],
};

test("qualified gate output is bound to the configured canonical executable", async () => {
  let invocation: { executable: string; args: readonly string[] } | undefined;
  const gate = createProviderTurnGate({
    gateExecutable: "/opt/devspace/provider-gate",
    subagents,
    execute: async (gateExecutable, args) => {
      invocation = { executable: gateExecutable, args };
      return { stdout: JSON.stringify({ status: "qualified", executable, generation }) };
    },
  });
  const result = await gate.prepare("codex", "agt_test", 42);
  assert.equal(result.isOk(), true);
  if (result.isErr()) throw result.error;
  assert.equal(result.value.generation, generation);
  assert.equal(result.value.driver.provider, "codex");
  assert.deepEqual(invocation, {
    executable: "/opt/devspace/provider-gate",
    args: ["admit", "codex", "agt_test", "42"],
  });
});

test("blocked, malformed, mismatched, and timed-out gates fail only the turn", async (t) => {
  const cases: Array<{
    name: string;
    execute: () => Promise<{ stdout: string }>;
    retryable: boolean;
  }> = [
    {
      name: "blocked",
      execute: async () => ({ stdout: JSON.stringify({
        status: "blocked",
        reason: "provider_busy",
        retryable: true,
      }) }),
      retryable: true,
    },
    {
      name: "malformed",
      execute: async () => ({ stdout: "not-json" }),
      retryable: false,
    },
    {
      name: "mismatched executable",
      execute: async () => ({ stdout: JSON.stringify({
        status: "qualified",
        executable: "/wrong/provider",
        generation,
      }) }),
      retryable: false,
    },
    {
      name: "timeout",
      execute: async () => {
        const error = new Error("private child output") as Error & { killed: boolean };
        error.killed = true;
        throw error;
      },
      retryable: true,
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const gate = createProviderTurnGate({
        gateExecutable: "/opt/devspace/provider-gate",
        subagents,
        execute: entry.execute,
      });
      const result = await gate.prepare("claude", "agt_test", 9);
      assert.equal(result.isErr(), true);
      if (result.isOk()) return;
      assert.equal(result.error.code, "PROVIDER_UNAVAILABLE");
      assert.equal(result.error.retryable, entry.retryable);
      assert.doesNotMatch(result.error.message, /private child output/);
    });
  }
});
