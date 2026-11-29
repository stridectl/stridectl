import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_API_BASE_URL =
  process.env.STRIDECTL_API_URL || "https://api.stridectl.dev";

export interface AuthSession {
  apiBaseUrl: string;
  accessToken: string;
  tokenType: string;
  expiresAt?: string;
  org?: string;
}

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval?: number;
}

export function getAuthStorePath(baseDir = join(homedir(), ".stridectl")): string {
  return join(baseDir, "auth.json");
}

export async function loadAuthSession(
  baseDir = join(homedir(), ".stridectl")
): Promise<AuthSession | null> {
  if (process.env.STRIDECTL_TOKEN) {
    return {
      apiBaseUrl: DEFAULT_API_BASE_URL,
      accessToken: process.env.STRIDECTL_TOKEN,
      tokenType: "Bearer",
      org: process.env.STRIDECTL_ORG,
    };
  }

  try {
    const raw = await readFile(getAuthStorePath(baseDir), "utf8");
    const parsed = JSON.parse(raw) as AuthSession;
    if (!parsed.accessToken) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveAuthSession(
  session: AuthSession,
  baseDir = join(homedir(), ".stridectl")
): Promise<string> {
  const storePath = getAuthStorePath(baseDir);
  await mkdir(dirname(storePath), { recursive: true });
  await writeFile(storePath, JSON.stringify(session, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(storePath, 0o600).catch(() => {});
  return storePath;
}

export async function clearAuthSession(
  baseDir = join(homedir(), ".stridectl")
): Promise<boolean> {
  try {
    await unlink(getAuthStorePath(baseDir));
    return true;
  } catch {
    return false;
  }
}

/**
 * Initiates an RFC 8628 OAuth2 Device Authorization Grant.
 * Never auto-opens a browser — callers display verification_uri + user_code.
 */
export async function requestDeviceCode(opts: {
  apiBaseUrl?: string;
  clientId?: string;
}): Promise<DeviceCodeResponse> {
  const apiBaseUrl = (opts.apiBaseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const res = await fetch(`${apiBaseUrl}/oauth/device/code`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_id: opts.clientId || "stridectl-cli",
      scope: "workspace:read",
    }),
  });
  if (!res.ok) {
    throw new Error(`Device auth request failed (HTTP ${res.status})`);
  }
  return (await res.json()) as DeviceCodeResponse;
}

export async function pollDeviceToken(opts: {
  apiBaseUrl?: string;
  deviceCode: string;
  intervalSec?: number;
  maxAttempts?: number;
}): Promise<AuthSession> {
  const apiBaseUrl = (opts.apiBaseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const intervalMs = Math.max(opts.intervalSec ?? 5, 1) * 1000;
  const maxAttempts = opts.maxAttempts ?? 60;

  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const res = await fetch(`${apiBaseUrl}/oauth/device/token`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: opts.deviceCode,
        client_id: "stridectl-cli",
      }),
    });

    const data = (await res.json()) as {
      access_token?: string;
      token_type?: string;
      expires_in?: number;
      error?: string;
    };

    if (res.ok && data.access_token) {
      return {
        apiBaseUrl,
        accessToken: data.access_token,
        tokenType: data.token_type || "Bearer",
        expiresAt: data.expires_in
          ? new Date(Date.now() + data.expires_in * 1000).toISOString()
          : undefined,
      };
    }

    if (data.error === "authorization_pending" || data.error === "slow_down") {
      continue;
    }

    throw new Error(`Device auth failed: ${data.error || `HTTP ${res.status}`}`);
  }

  throw new Error("Device auth timed out waiting for user confirmation.");
}
