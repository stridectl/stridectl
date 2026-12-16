import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type ProviderId = "openai" | "anthropic" | "gemini" | "openrouter" | "groq";

export const PROVIDER_ENV_MAP: Record<ProviderId, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
};

export const VALID_PROVIDERS = Object.keys(PROVIDER_ENV_MAP) as ProviderId[];

function keysFilePath(baseDir = join(homedir(), ".stridectl")): string {
  return join(baseDir, "keys.json");
}

async function readKeyStore(baseDir?: string): Promise<Partial<Record<ProviderId, string>>> {
  try {
    const raw = await readFile(keysFilePath(baseDir), "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

async function writeKeyStore(
  data: Partial<Record<ProviderId, string>>,
  baseDir = join(homedir(), ".stridectl")
): Promise<void> {
  await mkdir(baseDir, { recursive: true });
  const target = keysFilePath(baseDir);
  await writeFile(target, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(target, 0o600);
}

export async function setProviderKey(
  provider: ProviderId,
  apiKey: string,
  baseDir?: string
): Promise<void> {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    throw new Error("API key cannot be empty.");
  }
  const store = await readKeyStore(baseDir);
  store[provider] = trimmed;
  await writeKeyStore(store, baseDir);
}

/** True when the BYOK keystore holds a key for the provider owning envVar. */
export async function hasStoredKeyForEnvVar(
  envVar: string,
  baseDir?: string
): Promise<boolean> {
  const store = await readKeyStore(baseDir);
  return VALID_PROVIDERS.some(
    (provider) => PROVIDER_ENV_MAP[provider] === envVar && Boolean(store[provider]?.trim())
  );
}

export async function removeProviderKey(
  provider: ProviderId,
  baseDir?: string
): Promise<boolean> {
  const store = await readKeyStore(baseDir);
  if (!(provider in store)) return false;
  delete store[provider];
  await writeKeyStore(store, baseDir);
  return true;
}

export interface KeyStatus {
  provider: ProviderId;
  envVar: string;
  configured: boolean;
  source: "keystore" | "env" | "none";
  masked: string | null;
}

function maskSecret(secret: string): string {
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

export async function listProviderKeys(baseDir?: string): Promise<KeyStatus[]> {
  const store = await readKeyStore(baseDir);
  return VALID_PROVIDERS.map((provider) => {
    const envVar = PROVIDER_ENV_MAP[provider];
    const storedVal = store[provider];
    const envVal = process.env[envVar];

    if (storedVal) {
      return {
        provider,
        envVar,
        configured: true,
        source: "keystore",
        masked: maskSecret(storedVal),
      };
    }
    if (envVal) {
      return {
        provider,
        envVar,
        configured: true,
        source: "env",
        masked: maskSecret(envVal),
      };
    }
    return {
      provider,
      envVar,
      configured: false,
      source: "none",
      masked: null,
    };
  });
}

export async function resolveProviderEnv(baseDir?: string): Promise<Record<string, string>> {
  const store = await readKeyStore(baseDir);
  const env: Record<string, string> = {};
  for (const provider of VALID_PROVIDERS) {
    const val = store[provider];
    if (val) {
      env[PROVIDER_ENV_MAP[provider]] = val;
    }
  }
  return env;
}
