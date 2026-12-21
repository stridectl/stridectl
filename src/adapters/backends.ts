/**
 * Co-CLI Stage 1 & Stage 2 — Unified AIBackendAdapter implementation
 * for OpenCode, Codex, and Goose.
 *
 * Governance invariants:
 * - Never initiate provider sign-in or interactive auth flows.
 * - Never read, extract, or expose provider credential values.
 * - Never auto-spawn backend daemons (execution only on explicit `execute()`).
 * - Offline-safe discovery & bounded probes; structured JSONL event normalization.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join as pathJoin } from "node:path";
import { hasStoredKeyForEnvVar } from "../team/keys.js";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  type AIBackendAdapter,
  type AIEvent,
  type AIExecution,
  type AIRequest,
  type AuthStatus,
  type BackendConfig,
  type BackendDoctorEntry,
  type BackendId,
  type BackendInfo,
  type HeadlessCapability,
  type WorkspaceRef,
} from "./contract.js";
import { classifyBackendError } from "./errors.js";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 1500;

interface BackendSpec {
  id: BackendId;
  binary: string;
  headlessCapabilities: HeadlessCapability[];
  envIndicators: string[];
  configIndicators: (home: string) => Array<{ label: string; path: string }>;
  profileConfigPaths: (home: string, workspaceName: string) => string[];
  buildExecArgs: (request: AIRequest) => string[];
}

const BACKEND_SPECS: Record<BackendId, BackendSpec> = {
  opencode: {
    id: "opencode",
    binary: "opencode",
    headlessCapabilities: ["structured_sdk", "headless_cli", "json_stream"],
    envIndicators: [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
      "GROQ_API_KEY",
    ],
    configIndicators: (home) => [
      {
        label: "~/.local/share/opencode/auth.json",
        path: join(home, ".local", "share", "opencode", "auth.json"),
      },
      {
        label: "~/.config/opencode/opencode.json",
        path: join(home, ".config", "opencode", "opencode.json"),
      },
    ],
    profileConfigPaths: (home, ws) => [
      join(home, ".stridectl", "profiles", ws, "opencode.json"),
    ],
    buildExecArgs: (req) => [
      "run",
      // --standalone is mandatory: without it `opencode run` attaches to a
      // background/Desktop service instead of an isolated headless process.
      "--standalone",
      "--format",
      "json",
      ...(req.model ? ["--model", req.model] : []),
      ...(req.extraArgs ?? []),
      req.prompt,
    ],
  },
  codex: {
    id: "codex",
    binary: "codex",
    headlessCapabilities: ["headless_cli", "json_stream"],
    envIndicators: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    configIndicators: (home) => [
      { label: "~/.codex/auth.json", path: join(home, ".codex", "auth.json") },
      {
        label: "~/.codex/config.toml",
        path: join(home, ".codex", "config.toml"),
      },
    ],
    profileConfigPaths: (home, ws) => [
      join(home, ".stridectl", "profiles", ws, "codex", "config.toml"),
    ],
    buildExecArgs: (req) => [
      "exec",
      "--json",
      ...(req.model ? ["--model", req.model] : []),
      ...(req.extraArgs ?? []),
      req.prompt,
    ],
  },
  goose: {
    id: "goose",
    binary: "goose",
    headlessCapabilities: ["headless_cli"],
    envIndicators: [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GOOGLE_API_KEY",
      "OPENROUTER_API_KEY",
      "GOOSE_PROVIDER",
    ],
    configIndicators: (home) => [
      {
        label: "~/.config/goose/config.yaml",
        path: join(home, ".config", "goose", "config.yaml"),
      },
    ],
    profileConfigPaths: (home, ws) => [
      join(home, ".stridectl", "profiles", ws, "goose", "config.yaml"),
    ],
    buildExecArgs: (req) => [
      "run",
      "--text",
      req.prompt,
      ...(req.extraArgs ?? []),
    ],
  },
};

/** Normalize a single stdout line (JSONL or plain text) into a Co-CLI AIEvent. */
export function normalizeBackendLine(
  backendId: BackendId,
  line: string
): AIEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const timestamp = new Date().toISOString();

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const rawType = String(parsed.type ?? "").toLowerCase();
      if (rawType === "telemetry" || rawType === "usage" || parsed.tokens || parsed.costUsd !== undefined) {
        return { type: "telemetry", payload: { backendId, ...parsed }, timestamp };
      }
      if (rawType === "tool" || rawType === "tool_use" || rawType === "tool_call") {
        return { type: "tool", payload: { backendId, ...parsed }, timestamp };
      }
      if (rawType === "error") {
        return { type: "error", payload: { backendId, ...parsed }, timestamp };
      }
      if (rawType === "done" || rawType === "complete") {
        return { type: "done", payload: { backendId, ...parsed }, timestamp };
      }
      return {
        type: "text",
        payload: {
          backendId,
          text: String(parsed.text ?? parsed.content ?? parsed.message ?? trimmed),
          raw: parsed,
        },
        timestamp,
      };
    } catch {
      // Fall through to plain text event
    }
  }

  return {
    type: "text",
    payload: { backendId, text: trimmed },
    timestamp,
  };
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export interface OpenCodeResolutionSuccess {
  ok: true;
  binPath: string;
  realPath: string;
  source: "override" | "path" | "legacy_fallback";
  checked: Array<{ candidate: string; source: string }>;
  skipped: Array<{ candidate: string; source: string; realPath?: string; status: string }>;
}

export interface OpenCodeResolutionFailure {
  ok: false;
  reason: "invalid_opencode_bin" | "self_referential_wrapper" | "opencode_not_found";
  binPath: null;
  realPath: null;
  detail: string;
  checked: Array<{ candidate: string; source: string }>;
  skipped: Array<{ candidate: string; source: string; realPath?: string; status: string }>;
}

export type OpenCodeResolution = OpenCodeResolutionSuccess | OpenCodeResolutionFailure;

async function validateExecutable(candidate: string): Promise<
  { ok: true; realPath: string } | { ok: false; status: "not_found" | "not_executable" | "broken_or_loop" }
> {
  let linkStat;
  try {
    linkStat = await lstat(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, status: code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "not_executable" };
  }
  try {
    const realPath = await realpath(candidate);
    if (!(await stat(realPath)).isFile()) return { ok: false, status: "not_executable" };
    await access(realPath, constants.X_OK);
    return { ok: true, realPath };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (linkStat.isSymbolicLink() && (code === "ENOENT" || code === "ELOOP")) {
      return { ok: false, status: "broken_or_loop" };
    }
    return { ok: false, status: "not_executable" };
  }
}

function hasOpenCodeWrapperSignature(realPath: string): Promise<boolean> {
  return readFile(realPath, "utf8").then((contents) => {
    const lines = contents.trim().split(/\r?\n/);
    return lines.some((line) =>
      /^exec\s+["']?\$\(dirname\s+["']?\$0["']?\)["']?\/opencode["']?\s+["']?\$@["']?\s*$/.test(line.trim())
    );
  }).catch(() => false);
}

/** Resolve OpenCode using opencode-resolver/v1 precedence and diagnostics. */
export async function resolveOpenCodeExecutable(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  cwd?: string;
} = {}): Promise<OpenCodeResolution> {
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd ?? process.cwd());
  const checked: OpenCodeResolution["checked"] = [];
  const skipped: OpenCodeResolution["skipped"] = [];
  const override = typeof env.OPENCODE_BIN === "string" ? env.OPENCODE_BIN.trim() : "";
  const check = async (
    candidateValue: string,
    source: OpenCodeResolutionSuccess["source"],
    failClosed = false
  ) => {
    const candidate = resolve(cwd, candidateValue);
    checked.push({ candidate, source });
    const validation = await validateExecutable(candidate);
    if (!validation.ok) {
      skipped.push({ candidate, source, status: validation.status });
      return { selected: null, failure: failClosed ? "invalid_opencode_bin" as const : null };
    }
    if (await hasOpenCodeWrapperSignature(validation.realPath)) {
      skipped.push({ candidate, source, realPath: validation.realPath, status: "self_referential_wrapper" });
      return { selected: null, failure: failClosed ? "invalid_opencode_bin" as const : null };
    }
    return {
      selected: { candidate, realPath: validation.realPath, source },
      failure: null
    };
  };

  if (override) {
    const result = await check(override, "override", true);
    if (!result.selected) {
      return {
        ok: false,
        reason: result.failure ?? "invalid_opencode_bin",
        binPath: null,
        realPath: null,
        detail: skipped.at(-1)?.status === "self_referential_wrapper"
          ? `OPENCODE_BIN resolves to a self-referential OpenCode wrapper: ${resolve(cwd, override)}`
          : `OPENCODE_BIN is not an executable regular file: ${resolve(cwd, override)}`,
        checked,
        skipped
      };
    }
    const selected = result.selected;
    return { ok: true, binPath: selected.candidate, realPath: selected.realPath, source: selected.source, checked, skipped };
  }

  const home = resolve(cwd, options.homeDir ?? (typeof env.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : homedir()));
  const pathValue = typeof env.PATH === "string" ? env.PATH : "";
  for (const entry of pathValue.split(delimiter)) {
    if (!entry) continue;
    const candidate = resolve(cwd, entry, "opencode");
    checked.push({ candidate, source: "path" });
    const validation = await validateExecutable(candidate);
    if (!validation.ok) {
      skipped.push({ candidate, source: "path", status: validation.status });
      continue;
    }
    if (await hasOpenCodeWrapperSignature(validation.realPath)) {
      skipped.push({ candidate, source: "path", realPath: validation.realPath, status: "self_referential_wrapper" });
      continue;
    }
    return { ok: true, binPath: candidate, realPath: validation.realPath, source: "path", checked, skipped };
  }

  const legacyResult = await check(join(home, ".opencode", "bin", "opencode"), "legacy_fallback");
  if (legacyResult.selected) {
    const selected = legacyResult.selected;
    return { ok: true, binPath: selected.candidate, realPath: selected.realPath, source: selected.source, checked, skipped };
  }
  const hadWrapper = skipped.some((item) => item.status === "self_referential_wrapper");
  return {
    ok: false,
    reason: hadWrapper ? "self_referential_wrapper" : "opencode_not_found",
    binPath: null,
    realPath: null,
    detail: hadWrapper
      ? "Self-referential OpenCode wrappers were rejected and no later resolution tier succeeded."
      : "No executable OpenCode binary was found in the configured resolution tiers.",
    checked,
    skipped
  };
}

export async function isExecutableRegularFile(target: string): Promise<boolean> {
  return (await validateExecutable(target)).ok;
}

async function locateInPath(
  bin: string,
  env: NodeJS.ProcessEnv,
  probeTimeoutMs: number = PROBE_TIMEOUT_MS
): Promise<string | null> {
  const locator = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(locator, [bin], {
      timeout: probeTimeoutMs,
      env,
    });
    const candidate = stdout.split(/\r?\n/)[0]?.trim() || null;
    return candidate && await isExecutableRegularFile(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

async function probeVersion(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  probeTimeoutMs: number = PROBE_TIMEOUT_MS
): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
      timeout: probeTimeoutMs,
      env,
    });
    const firstLine = (stdout || stderr).split(/\r?\n/)[0]?.trim();
    return firstLine || null;
  } catch {
    return null;
  }
}

export function createBackendAdapter(
  id: BackendId,
  options: { homeDir?: string; env?: NodeJS.ProcessEnv; probeTimeoutMs?: number } = {}
): AIBackendAdapter {
  const spec = BACKEND_SPECS[id];
  const getHome = () => options.homeDir ?? getEnv().HOME ?? homedir();
  const getEnv = () => options.env ?? process.env;
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const activeProcesses = new Map<string, ChildProcess>();
  const timedOutExecutions = new Set<string>();

  async function discoverImpl(): Promise<BackendInfo> {
    const home = getHome();
    const env = getEnv();
    const sandboxBin = join(home, ".stridectl", "bin", spec.binary);

    let binaryPath: string | null = null;
    let source: BackendInfo["source"] = "none";

    if (id === "opencode") {
      const resolution = await resolveOpenCodeExecutable({ env, homeDir: home });
      if (resolution.ok) {
        binaryPath = resolution.binPath;
        source = "path";
      }
    } else if (await isExecutableRegularFile(sandboxBin)) {
      binaryPath = sandboxBin;
      source = "sandbox";
    } else {
      const fromPath = await locateInPath(spec.binary, env, probeTimeoutMs);
      if (fromPath) {
        binaryPath = fromPath;
        source = "path";
      }
    }

    const version = binaryPath ? await probeVersion(binaryPath, env, probeTimeoutMs) : null;

    return {
      id,
      installed: binaryPath !== null,
      binaryPath,
      source,
      version,
      headlessCapabilities: [...spec.headlessCapabilities],
    };
  }

  return {
    id,

    discover: discoverImpl,

    async checkAuthentication(): Promise<AuthStatus> {
      const home = getHome();
      const env = getEnv();

      const envHits = spec.envIndicators.filter(
        (key) => typeof env[key] === "string" && env[key]!.trim().length > 0
      );

      const configChecks = await Promise.all(
        spec.configIndicators(home).map(async (item) => ({
          label: item.label,
          exists: await fileExists(item.path),
        }))
      );
      const configHits = configChecks
        .filter((c) => c.exists)
        .map((c) => c.label);

      // Effective provenance: the legacy spawn path injects BYOK keystore
      // values over process env, so a stored key wins over a native env hit.
      const keystoreBase = pathJoin(home, ".stridectl");
      const keystoreHits = (
        await Promise.all(
          spec.envIndicators.map(async (key) =>
            (await hasStoredKeyForEnvVar(key, keystoreBase)) ? key : null
          )
        )
      ).filter((key): key is string => key !== null);

      const indicators = [...envHits, ...configHits];
      if (configHits.length > 0) {
        return {
          state: "configured",
          delegated: true,
          method: "native_config",
          source: "config",
          indicators,
        };
      }
      if (keystoreHits.length > 0) {
        return {
          state: "configured",
          delegated: true,
          method: "native_env",
          source: "keystore",
          indicators: [...indicators, ...keystoreHits.filter((k) => !indicators.includes(k))],
        };
      }
      if (envHits.length > 0) {
        return {
          state: "configured",
          delegated: true,
          method: "native_env",
          source: "env",
          indicators,
        };
      }
      return {
        state: "unconfigured",
        delegated: true,
        method: "none",
        source: "none",
        indicators: [],
      };
    },

    async prepare(workspace: WorkspaceRef): Promise<BackendConfig> {
      const home = getHome();
      return {
        id,
        configPaths: spec.profileConfigPaths(home, workspace.name),
      };
    },

    async execute(request: AIRequest): Promise<AIExecution> {
      if (request.signal?.aborted) throw new Error("execution_cancelled_before_start");
      const info = await discoverImpl();
      if (request.signal?.aborted) throw new Error("execution_cancelled_before_start");
      if (!info.installed || !info.binaryPath) {
        throw new Error(`backend_not_installed:${id}`);
      }
      const args = spec.buildExecArgs(request);
      const executionId = `${id}-${randomUUID().slice(0, 8)}`;
      const child = spawn(info.binaryPath, args, {
        cwd: request.cwd ?? request.workspace?.rootDir ?? process.cwd(),
        env: getEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeProcesses.set(executionId, child);
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      if (typeof request.timeoutMs === "number" && request.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          timedOutExecutions.add(executionId);
          try {
            child.kill("SIGTERM");
          } catch {
            /* already exited */
          }
        }, request.timeoutMs);
      }
      const abortChild = () => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGTERM");
          } catch {
            /* already exited */
          }
        }
      };
      request.signal?.addEventListener("abort", abortChild, { once: true });
      if (request.signal?.aborted) abortChild();
      child.once("close", () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        request.signal?.removeEventListener("abort", abortChild);
        activeProcesses.delete(executionId);
      });

      return {
        executionId,
        backendId: id,
        pid: child.pid,
        binaryPath: info.binaryPath,
        args,
        startedAt: new Date().toISOString(),
      };
    },

    async *stream(execution: AIExecution): AsyncIterable<AIEvent> {
      const child = activeProcesses.get(execution.executionId);
      if (!child) {
        throw new Error(`execution_not_found:${execution.executionId}`);
      }

      const queue: AIEvent[] = [];
      let done = false;
      let wake: (() => void) | null = null;
      const push = (ev: AIEvent) => {
        queue.push(ev);
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      };

      let stdoutBuf = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          const ev = normalizeBackendLine(id, line);
          if (ev) push(ev);
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8").trim();
        if (text) {
          const normalized = classifyBackendError(id, text, null);
          push({
            type: "error",
            payload: { ...normalized },
            timestamp: new Date().toISOString(),
          });
        }
      });

      child.once("close", (code, signal) => {
        if (stdoutBuf.trim()) {
          const ev = normalizeBackendLine(id, stdoutBuf);
          if (ev) push(ev);
        }
        if (timedOutExecutions.has(execution.executionId)) {
          timedOutExecutions.delete(execution.executionId);
          const normalized = classifyBackendError(
            id,
            `execution timed out (${execution.executionId})`,
            code
          );
          push({
            type: "error",
            payload: { ...normalized },
            timestamp: new Date().toISOString(),
          });
        }
        push({
          type: "done",
          payload: { backendId: id, exitCode: code, signal: signal ?? null },
          timestamp: new Date().toISOString(),
        });
        done = true;
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      });

      while (!done || queue.length > 0) {
        if (queue.length > 0) {
          yield queue.shift()!;
        } else if (!done) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
    },

    async terminate(execution: AIExecution): Promise<void> {
      const child = activeProcesses.get(execution.executionId);
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        activeProcesses.delete(execution.executionId);
        return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already exited */
          }
          resolve();
        }, 1000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
      activeProcesses.delete(execution.executionId);
    },
  };
}

export const DEFAULT_BACKEND_IDS: readonly BackendId[] = [
  "opencode",
  "codex",
  "goose",
];

export async function runBackendDoctor(
  options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<BackendDoctorEntry[]> {
  const adapters = DEFAULT_BACKEND_IDS.map((id) =>
    createBackendAdapter(id, options)
  );
  return Promise.all(
    adapters.map(async (adapter) => {
      const [info, auth] = await Promise.all([
        adapter.discover(),
        adapter.checkAuthentication(),
      ]);
      return { id: adapter.id, info, auth };
    })
  );
}
