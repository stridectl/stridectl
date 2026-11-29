import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { compileAllProfiles, type SyncAllResult } from "../adapters/opencode.js";
import { DEFAULT_API_BASE_URL, loadAuthSession } from "./auth.js";

export interface RemoteSyncDryRun {
  dryRun: true;
  org: string;
  endpoint: string;
  authenticated: boolean;
  cachePath: string;
}

export async function syncOrgProfile(opts: {
  org: string;
  apiBaseUrl?: string;
  baseDir?: string;
  dryRun?: boolean;
}): Promise<RemoteSyncDryRun | (SyncAllResult & { source: string })> {
  const safeOrg = opts.org.replace(/[^a-zA-Z0-9_-]/g, "-");
  const baseDir = opts.baseDir ?? join(homedir(), ".stridectl");
  const session = await loadAuthSession(baseDir);
  const apiBaseUrl = (
    opts.apiBaseUrl ||
    session?.apiBaseUrl ||
    DEFAULT_API_BASE_URL
  ).replace(/\/+$/, "");

  const endpoint = `${apiBaseUrl}/v1/orgs/${encodeURIComponent(safeOrg)}/workspace.yaml`;
  const cachePath = join(baseDir, "profiles", safeOrg, "workspace.remote.yaml");

  if (opts.dryRun) {
    return {
      dryRun: true,
      org: safeOrg,
      endpoint,
      authenticated: Boolean(session?.accessToken),
      cachePath,
    };
  }

  if (!session?.accessToken) {
    throw new Error(
      `Not authenticated. Run \`stridectl login\` or set STRIDECTL_TOKEN before \`stridectl sync --org ${safeOrg}\`.`
    );
  }

  const res = await fetch(endpoint, {
    headers: {
      authorization: `${session.tokenType} ${session.accessToken}`,
      accept: "application/yaml, text/yaml, text/plain",
    },
  });

  if (!res.ok) {
    throw new Error(`Failed to fetch org policy from ${endpoint} (HTTP ${res.status})`);
  }

  const yamlText = await res.text();
  await mkdir(join(baseDir, "profiles", safeOrg), { recursive: true });
  await writeFile(cachePath, yamlText, "utf8");

  const compiled = await compileAllProfiles(cachePath, join(baseDir, "profiles"));
  return { ...compiled, source: endpoint };
}
