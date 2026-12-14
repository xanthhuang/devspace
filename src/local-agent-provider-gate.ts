import { execFile } from "node:child_process";
import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { Result, type Result as BetterResult } from "better-result";
import { ClaudeLocalAgentDriver } from "./local-agent-claude.js";
import { CodexLocalAgentDriver } from "./local-agent-codex.js";
import {
  localAgentProviderEnvironment,
  type SubagentsConfig,
} from "./local-agent-config.js";
import { AgentProviderUnavailableError } from "./local-agent-errors.js";
import type { LocalAgentProvider } from "./local-agent-profiles.js";
import type { LocalAgentDriver } from "./local-agent-runtime.js";

const execFileAsync = promisify(execFile);
const GATE_TIMEOUT_MS = 180_000;
const GATE_MAX_BUFFER_BYTES = 64 * 1024;
const GENERATION_PATTERN = /^[0-9a-f]{64}$/;
const BLOCK_REASON_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

export interface PreparedProviderTurn {
  driver: LocalAgentDriver;
  generation: string;
}

export interface ProviderTurnGate {
  prepare(
    provider: LocalAgentProvider,
    agentId: string,
    turnId: number,
  ): Promise<BetterResult<PreparedProviderTurn, AgentProviderUnavailableError>>;
}

interface GateCommandResult {
  stdout: string;
}

export interface ProviderGateOptions {
  gateExecutable: string;
  subagents: SubagentsConfig;
  env?: NodeJS.ProcessEnv;
  execute?: (
    executable: string,
    args: readonly string[],
  ) => Promise<GateCommandResult>;
}

export function createProviderTurnGate(options: ProviderGateOptions): ProviderTurnGate {
  const inheritedEnv = options.env ?? process.env;
  const execute = options.execute ?? executeGate;
  return {
    async prepare(provider, agentId, turnId) {
      if (provider !== "codex" && provider !== "claude") {
        return Result.err(unavailable(provider, agentId, false, "Provider qualification is not supported."));
      }
      try {
        if (!isAbsolute(options.gateExecutable)) throw new Error("gate path is not absolute");
        const configuredEnv = localAgentProviderEnvironment(options.subagents, provider, inheritedEnv);
        const configuredCommand = provider === "codex"
          ? configuredEnv.CODEX_COMMAND
          : configuredEnv.CLAUDE_COMMAND;
        if (!configuredCommand || !isAbsolute(configuredCommand)) {
          throw new Error("configured provider command is not absolute");
        }
        const result = await execute(options.gateExecutable, [
          "admit",
          provider,
          agentId,
          String(turnId),
        ]);
        const response = parseGateResponse(result.stdout);
        if (response.status === "blocked") {
          return Result.err(unavailable(
            provider,
            agentId,
            response.retryable,
            `Provider qualification blocked: ${response.reason}.`,
          ));
        }
        const configuredRealpath = await realpath(configuredCommand);
        if (response.executable !== configuredRealpath || !isAbsolute(response.executable)) {
          throw new Error("qualified executable does not match configured provider command");
        }
        const executableStat = await stat(response.executable);
        if (!executableStat.isFile()) throw new Error("qualified executable is not a regular file");
        await access(response.executable, constants.X_OK);
        const env = provider === "codex"
          ? { ...configuredEnv, CODEX_COMMAND: response.executable }
          : { ...configuredEnv, CLAUDE_COMMAND: response.executable };
        const driver = provider === "codex"
          ? new CodexLocalAgentDriver(env)
          : new ClaudeLocalAgentDriver(undefined, env);
        return Result.ok({ driver, generation: response.generation });
      } catch (cause) {
        return Result.err(unavailable(
          provider,
          agentId,
          isRetryableGateFailure(cause),
          "Provider qualification is unavailable for this turn.",
          cause,
        ));
      }
    },
  };
}

async function executeGate(executable: string, args: readonly string[]): Promise<GateCommandResult> {
  const result = await execFileAsync(executable, [...args], {
    encoding: "utf8",
    timeout: GATE_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: GATE_MAX_BUFFER_BYTES,
    windowsHide: true,
  });
  return { stdout: result.stdout };
}

type GateResponse =
  | { status: "qualified"; executable: string; generation: string }
  | { status: "blocked"; reason: string; retryable: boolean };

function parseGateResponse(stdout: string): GateResponse {
  const value: unknown = JSON.parse(stdout);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid gate response");
  const record = value as Record<string, unknown>;
  if (
    record.status === "qualified"
    && typeof record.executable === "string"
    && typeof record.generation === "string"
    && GENERATION_PATTERN.test(record.generation)
    && Object.keys(record).length === 3
  ) {
    return { status: "qualified", executable: record.executable, generation: record.generation };
  }
  if (
    record.status === "blocked"
    && typeof record.reason === "string"
    && BLOCK_REASON_PATTERN.test(record.reason)
    && typeof record.retryable === "boolean"
    && Object.keys(record).length === 3
  ) {
    return { status: "blocked", reason: record.reason, retryable: record.retryable };
  }
  throw new Error("invalid gate response");
}

function unavailable(
  provider: LocalAgentProvider,
  agentId: string,
  retryable: boolean,
  message: string,
  cause?: unknown,
): AgentProviderUnavailableError {
  return new AgentProviderUnavailableError({
    code: "PROVIDER_UNAVAILABLE",
    provider,
    agentId,
    operation: "provider_gate",
    retryable,
    ...(cause === undefined ? {} : { cause }),
    message,
  });
}

function isRetryableGateFailure(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const error = cause as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
  return error.killed === true
    || error.signal === "SIGKILL"
    || error.signal === "SIGTERM"
    || error.code === "ETIMEDOUT";
}
