import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const McpServerSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("local"),
    command: z.array(z.string()).min(1),
    environment: z.record(z.string()).optional(),
    enabled: z.boolean().default(true),
  }),
  z.object({
    type: z.literal("remote"),
    url: z.string().url(),
    headers: z.record(z.string()).optional(),
    enabled: z.boolean().default(true),
  }),
]);

export const WorkspaceSchema = z.object({
  name: z.string().min(1).optional(),
  model: z.string().optional(),
  rules: z.array(z.string()).default([]),
  mcp: z.record(McpServerSchema).default({}),
  providers: z
    .record(
      z.object({
        baseURL: z.string().url().optional(),
        models: z.record(z.unknown()).optional(),
      })
    )
    .default({}),
});

export type WorkspaceConfig = z.infer<typeof WorkspaceSchema>;

export async function loadCanonicalWorkspace(workspaceFile = "workspace.yaml"): Promise<{
  workspaceName: string;
  config: WorkspaceConfig;
}> {
  const raw = await readFile(resolve(workspaceFile), "utf8");
  const config = WorkspaceSchema.parse(parseYaml(raw) ?? {});
  const workspaceName =
    config.name?.replace(/[^a-zA-Z0-9_-]/g, "-") ||
    basename(process.cwd()).replace(/[^a-zA-Z0-9_-]/g, "-") ||
    "default";

  return { workspaceName, config };
}
