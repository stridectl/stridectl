import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { compileCodexProfile } from "./codex.js";
import { compileGooseProfile } from "./goose.js";
import { loadCanonicalWorkspace, type WorkspaceConfig } from "./schema.js";

export interface SyncAllResult {
  workspaceName: string;
  profileDir: string;
  opencode: { opencodeJsonPath: string; agentsMdPath: string };
  codex: { codexDir: string; configTomlPath: string; agentsMdPath: string };
  goose: { gooseDir: string; configYamlPath: string; hintsPath: string };
}

export async function compileOpenCodeOnly(
  workspaceName: string,
  parsed: WorkspaceConfig,
  profileDir: string
): Promise<{ opencodeJsonPath: string; agentsMdPath: string }> {
  await mkdir(profileDir, { recursive: true });

  const opencodeConfig: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    instructions: ["AGENTS.md"],
  };

  if (parsed.model) opencodeConfig.model = parsed.model;
  if (Object.keys(parsed.mcp).length > 0) opencodeConfig.mcp = parsed.mcp;

  if (Object.keys(parsed.providers).length > 0) {
    opencodeConfig.provider = Object.fromEntries(
      Object.entries(parsed.providers).map(([id, cfg]) => [
        id,
        {
          ...(cfg.baseURL ? { options: { baseURL: cfg.baseURL } } : {}),
          ...(cfg.models ? { models: cfg.models } : {}),
        },
      ])
    );
  }

  const opencodeJsonPath = join(profileDir, "opencode.json");
  const agentsMdPath = join(profileDir, "AGENTS.md");
  const agentsContent = [
    `# Workspace Rules (${workspaceName})`,
    "",
    ...parsed.rules.map((r) => `- ${r}`),
    "",
  ].join("\n");

  await Promise.all([
    writeFile(opencodeJsonPath, JSON.stringify(opencodeConfig, null, 2) + "\n", "utf8"),
    writeFile(agentsMdPath, agentsContent, "utf8"),
  ]);

  return { opencodeJsonPath, agentsMdPath };
}

export async function compileAllProfiles(
  workspaceFile = "workspace.yaml",
  baseDir = join(homedir(), ".stridectl", "profiles")
): Promise<SyncAllResult> {
  const { workspaceName, config } = await loadCanonicalWorkspace(workspaceFile);
  const profileDir = join(baseDir, workspaceName);

  const [opencode, codex, goose] = await Promise.all([
    compileOpenCodeOnly(workspaceName, config, profileDir),
    compileCodexProfile(workspaceName, config, profileDir),
    compileGooseProfile(workspaceName, config, profileDir),
  ]);

  return { workspaceName, profileDir, opencode, codex, goose };
}
