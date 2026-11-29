/**
 * Co-CLI Stage 1 — Non-invasive discovery & delegated auth-state adapters
 * for OpenCode, Codex, and Goose.
 *
 * Governance invariants:
 * - Never initiate provider sign-in or interactive auth flows.
 * - Never read, extract, or expose provider credential values.
 * - Never auto-spawn backend daemons.
 * - Offline-safe: only local filesystem checks and bounded `--version` probes.
 */
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  Stage1BoundaryError,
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

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 1500;

interface BackendSpec {
  id: BackendId;
  binary: string;
  headlessCapabilities: HeadlessCapability[];
  envIndicators: string[];
  configIndicators: (home: string) => Array<{ label: string; path: string }>;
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
  },
};

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function locateInPath(
  bin: string,
  env: NodeJS.ProcessEnv
): Promise<string | null> {
  const locator = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(locator, [bin], {
      timeout: PROBE_TIMEOUT_MS,
      env,
    });
    return stdout.split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

async function probeVersion(
  binaryPath: string,
  env: NodeJS.ProcessEnv
): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
      timeout: PROBE_TIMEOUT_MS,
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
  options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): AIBackendAdapter {
  const spec = BACKEND_SPECS[id];
  const getHome = () => options.homeDir ?? homedir();
  const getEnv = () => options.env ?? process.env;

  return {
    id,

    async discover(): Promise<BackendInfo> {
      const home = getHome();
      const env = getEnv();
      const sandboxBin = join(home, ".stridectl", "bin", spec.binary);

      let binaryPath: string | null = null;
      let source: BackendInfo["source"] = "none";

      if (await fileExists(sandboxBin)) {
        binaryPath = sandboxBin;
        source = "sandbox";
      } else {
        const fromPath = await locateInPath(spec.binary, env);
        if (fromPath) {
          binaryPath = fromPath;
          source = "path";
        }
      }

      const version = binaryPath ? await probeVersion(binaryPath, env) : null;

      return {
        id,
        installed: binaryPath !== null,
        binaryPath,
        source,
        version,
        headlessCapabilities: [...spec.headlessCapabilities],
      };
    },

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

      const indicators = [...envHits, ...configHits];
      if (configHits.length > 0) {
        return {
          state: "configured",
          delegated: true,
          method: "native_config",
          indicators,
        };
      }
      if (envHits.length > 0) {
        return {
          state: "configured",
          delegated: true,
          method: "native_env",
          indicators,
        };
      }
      return {
        state: "unconfigured",
        delegated: true,
        method: "none",
        indicators: [],
      };
    },

    async prepare(_workspace: WorkspaceRef): Promise<BackendConfig> {
      throw new Stage1BoundaryError(id, "prepare");
    },

    async execute(_request: AIRequest): Promise<AIExecution> {
      throw new Stage1BoundaryError(id, "execute");
    },

    stream(_execution: AIExecution): AsyncIterable<AIEvent> {
      throw new Stage1BoundaryError(id, "stream");
    },

    async terminate(_execution: AIExecution): Promise<void> {
      throw new Stage1BoundaryError(id, "terminate");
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
