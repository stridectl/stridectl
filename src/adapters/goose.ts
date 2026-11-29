import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type { WorkspaceConfig } from "./schema.js";

export async function compileGooseProfile(
  workspaceName: string,
  config: WorkspaceConfig,
  profileDir: string
): Promise<{ gooseDir: string; configYamlPath: string; hintsPath: string }> {
  const gooseDir = join(profileDir, "goose");
  await mkdir(gooseDir, { recursive: true });

  const extensions: Record<string, unknown> = {};
  for (const [serverName, mcp] of Object.entries(config.mcp)) {
    if (mcp.type === "local") {
      const [cmd, ...args] = mcp.command;
      extensions[serverName] = {
        name: serverName,
        type: "stdio",
        cmd,
        args,
        enabled: mcp.enabled,
        ...(mcp.environment ? { envs: mcp.environment } : {}),
      };
    } else {
      extensions[serverName] = {
        name: serverName,
        type: "sse",
        uri: mcp.url,
        enabled: mcp.enabled,
        ...(mcp.headers ? { headers: mcp.headers } : {}),
      };
    }
  }

  const gooseConfig: Record<string, unknown> = {
    extensions,
  };

  if (config.model) {
    if (config.model.includes("/")) {
      const [provider, ...rest] = config.model.split("/");
      gooseConfig.GOOSE_PROVIDER = provider;
      gooseConfig.GOOSE_MODEL = rest.join("/");
    } else {
      gooseConfig.GOOSE_MODEL = config.model;
    }
  }

  const configYamlPath = join(gooseDir, "config.yaml");
  const hintsPath = join(gooseDir, ".goosehints");
  const hintsContent = [
    `# Workspace Rules (${workspaceName})`,
    "",
    ...config.rules.map((r) => `- ${r}`),
    "",
  ].join("\n");

  await Promise.all([
    writeFile(configYamlPath, stringifyYaml(gooseConfig), "utf8"),
    writeFile(hintsPath, hintsContent, "utf8"),
  ]);

  return { gooseDir, configYamlPath, hintsPath };
}
