import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 1500;

export interface DiscoveryReport {
  os: { platform: NodeJS.Platform; arch: string };
  managers: Record<"nvm" | "fnm" | "uv", string | null>;
  tools: Record<"opencode" | "goose" | "codex", string | null>;
}

async function pathExists(target: string): Promise<string | null> {
  try {
    await access(target);
    return target;
  } catch {
    return null;
  }
}

async function probeBinary(bin: string): Promise<string | null> {
  const locator = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(locator, [bin], {
      timeout: PROBE_TIMEOUT_MS,
    });
    return stdout.split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

export async function discoverEnvironment(): Promise<DiscoveryReport> {
  const home = homedir();
  const nvmDir = process.env.NVM_DIR || join(home, ".nvm");
  const fnmDir = process.env.FNM_DIR || join(home, ".local", "share", "fnm");
  const uvFallback = join(home, ".local", "bin", "uv");

  const [nvm, fnm, uvPath, uvLocal, opencode, goose, codex] =
    await Promise.allSettled([
      pathExists(nvmDir),
      pathExists(fnmDir),
      probeBinary("uv"),
      pathExists(uvFallback),
      probeBinary("opencode"),
      probeBinary("goose"),
      probeBinary("codex"),
    ]);

  const val = <T>(res: PromiseSettledResult<T>): T | null =>
    res.status === "fulfilled" ? res.value : null;

  return {
    os: { platform: process.platform, arch: process.arch },
    managers: {
      nvm: val(nvm),
      fnm: val(fnm),
      uv: val(uvPath) ?? val(uvLocal),
    },
    tools: {
      opencode: val(opencode),
      goose: val(goose),
      codex: val(codex),
    },
  };
}
