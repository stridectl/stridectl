import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { discoverEnvironment } from "./discover.js";

export interface SpawnPlan {
  binary: string;
  args: string[];
  profileDir: string;
  port: number;
  password: string;
  env: Record<string, string>;
}

export async function prepareOpenCodeSpawn(opts: {
  profile?: string;
  port?: number;
  baseDir?: string;
}): Promise<SpawnPlan> {
  const baseDir = opts.baseDir ?? join(homedir(), ".stridectl");
  const profileName = (opts.profile || "default").replace(/[^a-zA-Z0-9_-]/g, "-");
  const profileDir = join(baseDir, "profiles", profileName);

  // Prefer sandboxed binary in ~/.stridectl/bin/opencode, fallback to discovered PATH binary
  const sandboxBin = join(baseDir, "bin", "opencode");
  let binary: string | null = null;
  try {
    await access(sandboxBin);
    binary = sandboxBin;
  } catch {
    const envReport = await discoverEnvironment();
    binary = envReport.tools.opencode;
  }

  if (!binary) {
    throw new Error(
      "OpenCode binary not found. Run `stridectl install opencode` or install opencode globally."
    );
  }

  const port = opts.port ?? 0;
  const password = randomBytes(24).toString("hex");
  const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port)];

  const env: Record<string, string> = {
    OPENCODE_CONFIG_DIR: profileDir,
    OPENCODE_SERVER_PASSWORD: password,
    PATH: `${join(baseDir, "bin")}:${process.env.PATH ?? ""}`,
  };

  return { binary, args, profileDir, port, password, env };
}

export function launchOpenCodeServer(plan: SpawnPlan): ChildProcess {
  return spawn(plan.binary, plan.args, {
    env: { ...process.env, ...plan.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}
