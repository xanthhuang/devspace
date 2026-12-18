import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { conversationScopeIdFromRequestMeta } from "./request-meta.js";

const limit = 28 * 1024;
export const invalidGlobalInstructions =
  "Global AGENTS.md must be a readable regular file (no symlink), nonempty UTF-8, at most 28 KiB.";

export function readGlobalInstructions(agentDir: string | undefined) {
  if (!agentDir) throw new Error(invalidGlobalInstructions);
  const path = resolve(agentDir, "AGENTS.md");
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error();
      const bytes = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length !== stat.size) throw new Error();
      const body = bytes.subarray(0, length);
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
      if (!content.trim()) throw new Error();
      return { path, content, digest: createHash("sha256").update(body).digest("hex") };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error(invalidGlobalInstructions);
  }
}

function scopeKey(workspaceId: string, meta: unknown) {
  return JSON.stringify([workspaceId, conversationScopeIdFromRequestMeta(meta)]);
}

function blocked(text: string) {
  return { isError: true, content: [{ type: "text" as const, text: `executed=false\n${text}` }] };
}

export class GlobalInstructions {
  private readonly acknowledged = new Map<string, string>();

  constructor(private readonly agentDir: string) {}

  bootstrap(workspaceId: string, meta: unknown, fresh: boolean, files: { path: string; content: string }[]) {
    const current = readGlobalInstructions(this.agentDir);
    const key = scopeKey(workspaceId, meta);
    if (fresh) {
      const file = files.find(file => file.path === current.path);
      if (!file || file.content !== current.content) throw new Error("Global AGENTS.md changed during open. Reopen the workspace.");
      this.acknowledged.set(key, current.digest);
    } else if (this.acknowledged.get(key) !== current.digest) {
      return this.refresh(current);
    }
  }

  check(workspaceId: string, meta: unknown, cmd?: string) {
    let current;
    try {
      current = readGlobalInstructions(this.agentDir);
    } catch {
      return blocked(invalidGlobalInstructions);
    }
    const key = scopeKey(workspaceId, meta);
    const ack = cmd?.match(/^: devspace-ack-instructions ([a-f0-9]{64})$/);
    if (ack && ack[1] === current.digest) {
      this.acknowledged.set(key, current.digest);
      const result = "Global instructions acknowledged. executed=false. No operation was replayed.";
      return {
        content: [{ type: "text" as const, text: result }],
        structuredContent: { result, running: false, wall_time_ms: 0, output_truncated: false },
      };
    }
    if (ack || this.acknowledged.get(key) !== current.digest) return blocked(this.refresh(current));
  }

  private refresh({ digest, content }: ReturnType<typeof readGlobalInstructions>) {
    return `Read the latest global AGENTS.md and reconsider the operation. To acknowledge, call exec_command in this workspace with exactly this cmd:\n: devspace-ack-instructions ${digest}\nReissue only if still appropriate. Nothing is replayed automatically.\n\n${content}`;
  }
}
