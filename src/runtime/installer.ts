import { execFile } from "node:child_process";
import { mkdir, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { discoverEnvironment } from "./discover.js";

const execFileAsync = promisify(execFile);

export interface ToolSpec {
  id: "codex" | "cline" | "aider";
  ecosystem: "npm" | "uv";
  pkg: string;
  binName: string;
}

export const TOOL_CATALOG: Record<ToolSpec["id"], ToolSpec> = {
  codex: { id: "codex", ecosystem: "npm", pkg: "@openai/codex", binName: "codex" },
  cline: { id: "cline", ecosystem: "npm", pkg: "cline", binName: "cline" },
  aider: { id: "aider", ecosystem: "uv", pkg: "aider-chat", binName: "aider" },
};

export interface InstallResult {
  tool: ToolSpec;
  sandboxDir: string;
  binPath: string;
  command: string[];
  env: Record<string, string>;
  dryRun: boolean;
}

export async function installTool(
  toolId: ToolSpec["id"] | "opencode",
  opts: { baseDir?: string; dryRun?: boolean } = {}
): Promise<InstallResult> {
  if (toolId === "opencode") {
    throw new Error("native_cli_installation_not_managed:opencode; install OpenCode independently and let StrideCtl discover it");
  }
  const spec = TOOL_CATALOG[toolId];
  if (!spec) {
    throw new Error(`unknown_tool:${toolId}; available: ${Object.keys(TOOL_CATALOG).join(", ")}`);
  }
  const baseDir = opts.baseDir ?? join(homedir(), ".stridectl");
  const binDir = join(baseDir, "bin");
  const binPath = join(binDir, spec.binName);
  const dryRun = Boolean(opts.dryRun);

  if (spec.ecosystem === "npm") {
    const sandboxDir = join(baseDir, "tools", "npm", spec.id);
    const command = ["npm", "install", "--prefix", sandboxDir, "--no-save", spec.pkg];
    const targetBin = join(sandboxDir, "node_modules", ".bin", spec.binName);

    if (!dryRun) {
      await mkdir(sandboxDir, { recursive: true });
      await mkdir(binDir, { recursive: true });
      await execFileAsync(command[0]!, command.slice(1));
      await unlink(binPath).catch(() => {});
      await symlink(targetBin, binPath);
    }

    return { tool: spec, sandboxDir, binPath, command, env: {}, dryRun };
  }

  // Python / uv ecosystem
  const envReport = await discoverEnvironment();
  const uvBin = envReport.managers.uv ?? "uv";
  const sandboxDir = join(baseDir, "tools", "uv");
  const env = {
    UV_TOOL_DIR: sandboxDir,
    UV_TOOL_BIN_DIR: binDir,
  };
  const command = [uvBin, "tool", "install", "--force", spec.pkg];

  if (!dryRun) {
    await mkdir(sandboxDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await execFileAsync(command[0]!, command.slice(1), {
      env: { ...process.env, ...env },
    });
  }

  return { tool: spec, sandboxDir, binPath, command, env, dryRun };
}
