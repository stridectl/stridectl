import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { discoverEnvironment } from "./discover.js";
import { isExecutableRegularFile, resolveOpenCodeExecutable } from "../adapters/backends.js";
import type { BackendId } from "../adapters/contract.js";

export type EngineId = BackendId;

export interface EngineSpawnPlan {
  engine: EngineId;
  binary: string;
  args: string[];
  profileDir: string;
  env: Record<string, string>;
}

export async function prepareEngineSpawn(opts: {
  engine?: EngineId;
  profile?: string;
  port?: number;
  baseDir?: string;
  extraEnv?: Record<string, string>;
}): Promise<EngineSpawnPlan> {
  const engine: EngineId = opts.engine ?? "opencode";
  const baseDir = opts.baseDir ?? join(homedir(), ".stridectl");
  const profileName = (opts.profile || "default").replace(/[^a-zA-Z0-9_-]/g, "-");
  const rootProfileDir = join(baseDir, "profiles", profileName);

  if (engine === "openrouter-http") {
    throw new Error("openrouter_http_not_spawnable")
  }
  const baseEnv: Record<string, string> = {
    PATH: engine === "opencode" ? (process.env.PATH ?? "") : `${join(baseDir, "bin")}:${process.env.PATH ?? ""}`,
    ...(opts.extraEnv ?? {}),
  };
  const resolutionEnv = { ...process.env, ...baseEnv };

  let binary: string | null = null;
  if (engine === "opencode") {
    const resolution = await resolveOpenCodeExecutable({
      env: resolutionEnv,
      homeDir: resolutionEnv.HOME ?? homedir(),
    });
    if (!resolution.ok) {
      const error = new Error(resolution.detail);
      Object.assign(error, { code: resolution.reason, resolution });
      throw error;
    }
    binary = resolution.binPath;
  } else {
    // Keep Codex and Goose selection unchanged, but require a regular executable file.
    const sandboxBin = join(baseDir, "bin", engine);
    if (await isExecutableRegularFile(sandboxBin)) {
      binary = sandboxBin;
    } else {
      const envReport = await discoverEnvironment();
      const discovered = envReport.tools[engine];
      binary = discovered && await isExecutableRegularFile(discovered) ? discovered : null;
    }
  }

  if (!binary) {
    throw new Error(
      "Engine " + engine + " binary not found or is not executable. Install it or run stridectl doctor to check PATH."
    );
  }

  if (engine === "opencode") {
    const port = opts.port ?? 0;
    const password = randomBytes(24).toString("hex");
    return {
      engine,
      binary,
      args: ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
      profileDir: rootProfileDir,
      env: {
        ...baseEnv,
        OPENCODE_CONFIG_DIR: rootProfileDir,
        OPENCODE_SERVER_PASSWORD: password,
      },
    };
  }

  if (engine === "codex") {
    const codexDir = join(rootProfileDir, "codex");
    return {
      engine,
      binary,
      args: [],
      profileDir: codexDir,
      env: {
        ...baseEnv,
        CODEX_HOME: codexDir,
      },
    };
  }

  // engine === "goose"
  const gooseDir = join(rootProfileDir, "goose");
  return {
    engine,
    binary,
    args: ["session"],
    profileDir: gooseDir,
    env: {
      ...baseEnv,
      GOOSE_CONFIG_DIR: gooseDir,
    },
  };
}

export function launchEngineProcess(plan: EngineSpawnPlan): ChildProcess {
  const isInteractiveCli = plan.engine === "codex" || plan.engine === "goose";
  return spawn(plan.binary, plan.args, {
    env: { ...process.env, ...plan.env },
    stdio: isInteractiveCli ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}
