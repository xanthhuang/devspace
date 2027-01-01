import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClaudeLocalAgentDriver } from "./local-agent-claude.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { LocalAgentStore } from "./local-agent-store.js";

test("Claude Auto Memory follows the manager profile across restart and resume", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-claude-memory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "AGENTS.md"), "Test instructions.");
  const scope = { workspaceRoot: root };
  const profiles = ["claude-review", "claude-review-high", "claude-implement"].map(name => ({
    name, provider: "claude" as const, body: "", description: name, filePath: join(root, name), disabled: false,
  }));
  const ids = new Map<string, string>();
  for (const restart of [false, true]) {
    const settings: Record<string, unknown>[] = [];
    let resume: unknown;
    const driver = new ClaudeLocalAgentDriver(({ options, prompt }) => {
      resume = options.resume;
      settings.push(options.settings as Record<string, unknown>);
      return {
        close() {},
        async setPermissionMode() {},
        async applyFlagSettings(flags) { settings.push(flags); },
        async *[Symbol.asyncIterator]() {
          for await (const _ of prompt) yield { type: "result", session_id: "session", result: "ok" };
        },
      };
    });
    const manager = new LocalAgentManager({
      store: new LocalAgentStore(join(root, "state")), agentDir: root,
      drivers: [driver], pool: new LocalAgentRuntimePool(), loadProfiles: async () => profiles,
      subagents: { enabled: true, instructions: "on-demand", providers: [{ id: "claude", enabled: true }] },
    });
    try {
      for (const target of ["claude-review", "claude", "claude-review-high", "claude-implement"]) {
        const prompt = "claude-review-high";
        const { id } = (restart
          ? await manager.continue(ids.get(target)!, prompt, {}, scope)
          : await manager.start({ ...scope, target, prompt })).unwrap();
        ids.set(target, id);
        assert.equal((await manager.wait([id], scope)).unwrap()[0].status, "completed");
        assert.equal(resume, restart ? "session" : undefined);
        assert.equal(settings.length, 2);
        for (const flags of settings.splice(0)) {
          if (target === "claude-review" || target === "claude-review-high") {
            assert.equal(flags.autoMemoryEnabled, false);
          } else {
            assert.equal(Object.hasOwn(flags, "autoMemoryEnabled"), false);
          }
        }
      }
    } finally {
      await manager.close();
    }
  }
});
