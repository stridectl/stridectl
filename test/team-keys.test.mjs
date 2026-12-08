import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDER_ENV_MAP,
  VALID_PROVIDERS,
  setProviderKey,
  removeProviderKey,
  listProviderKeys,
  resolveProviderEnv,
} from "../src/team/keys.ts";

const ENV_VARS = Object.values(PROVIDER_ENV_MAP);

function clearProviderEnv() {
  for (const v of ENV_VARS) delete process.env[v];
}

async function makeBaseDir() {
  return mkdtemp(join(tmpdir(), "stridectl-keys-"));
}

test("setProviderKey trims surrounding whitespace and persists the trimmed key with 0600 mode", async () => {
  clearProviderEnv();
  const baseDir = await makeBaseDir();
  try {
    await setProviderKey("openai", "  sk-openai-1234567890  ", baseDir);

    const raw = await readFile(join(baseDir, "keys.json"), "utf8");
    const store = JSON.parse(raw);
    assert.equal(store.openai, "sk-openai-1234567890");
    assert.ok(raw.endsWith("\n"), "keys.json should end with a newline");

    const st = await stat(join(baseDir, "keys.json"));
    assert.equal(st.mode & 0o777, 0o600, "keys.json must be 0600");
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("setProviderKey rejects empty and whitespace-only keys without writing keys.json", async () => {
  clearProviderEnv();
  const baseDir = await makeBaseDir();
  try {
    for (const bad of ["", "   ", "\t"]) {
      await assert.rejects(
        () => setProviderKey("openai", bad, baseDir),
        /API key cannot be empty/
      );
    }
    await assert.rejects(access(join(baseDir, "keys.json")));
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("removeProviderKey returns false for an unknown provider and creates no store", async () => {
  clearProviderEnv();
  const baseDir = await makeBaseDir();
  try {
    assert.equal(await removeProviderKey("groq", baseDir), false);
    await assert.rejects(access(join(baseDir, "keys.json")));
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("removeProviderKey removes only the targeted provider", async () => {
  clearProviderEnv();
  const baseDir = await makeBaseDir();
  try {
    await setProviderKey("openai", "sk-openai-1234567890", baseDir);
    await setProviderKey("anthropic", "sk-anthropic-1234567890", baseDir);

    assert.equal(await removeProviderKey("openai", baseDir), true);
    const store = JSON.parse(await readFile(join(baseDir, "keys.json"), "utf8"));
    assert.ok(!("openai" in store), "openai should be removed");
    assert.equal(store.anthropic, "sk-anthropic-1234567890");

    // Removing again must report false (already removed).
    assert.equal(await removeProviderKey("openai", baseDir), false);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("listProviderKeys reports every provider as unconfigured when store and env are empty", async () => {
  clearProviderEnv();
  const baseDir = await makeBaseDir();
  try {
    const items = await listProviderKeys(baseDir);
    assert.equal(items.length, VALID_PROVIDERS.length);
    for (const item of items) {
      assert.equal(item.configured, false);
      assert.equal(item.source, "none");
      assert.equal(item.masked, null);
    }
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("listProviderKeys masks secrets: <=8 chars -> ****, longer -> first4...last4", async () => {
  clearProviderEnv();
  const baseDir = await makeBaseDir();
  try {
    await setProviderKey("openai", "short", baseDir);
    await setProviderKey("anthropic", "12345678", baseDir);
    await setProviderKey("gemini", "1234567890", baseDir);

    const items = await listProviderKeys(baseDir);
    const byProvider = new Map(items.map((i) => [i.provider, i]));
    assert.equal(byProvider.get("openai").source, "keystore");
    assert.equal(byProvider.get("openai").masked, "****");
    assert.equal(byProvider.get("anthropic").masked, "****");
    assert.equal(byProvider.get("gemini").masked, "1234...7890");
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("listProviderKeys falls back to provider environment variables when no stored key exists", async () => {
  const baseDir = await makeBaseDir();
  process.env.GEMINI_API_KEY = "env-gemini-key-1234";
  try {
    const items = await listProviderKeys(baseDir);
    const gemini = items.find((i) => i.provider === "gemini");
    assert.equal(gemini.configured, true);
    assert.equal(gemini.source, "env");
    assert.equal(gemini.masked, "env-...1234");

    const openai = items.find((i) => i.provider === "openai");
    assert.equal(openai.configured, false);
    assert.equal(openai.source, "none");
  } finally {
    delete process.env.GEMINI_API_KEY;
  }
});

test("listProviderKeys prefers a stored keystore value over the environment variable", async () => {
  clearProviderEnv();
  const baseDir = await makeBaseDir();
  try {
    await setProviderKey("openai", "sk-openai-1234567890", baseDir);
    process.env.OPENAI_API_KEY = "env-openai-key-1234";

    const items = await listProviderKeys(baseDir);
    const openai = items.find((i) => i.provider === "openai");
    assert.equal(openai.configured, true);
    assert.equal(openai.source, "keystore");
    assert.equal(openai.masked, "sk-o...7890");
  } finally {
    delete process.env.OPENAI_API_KEY;
  }
});

test("listProviderKeys treats a malformed or null keys.json as an empty store", async () => {
  const baseDir = await makeBaseDir();
  try {
    await writeFile(join(baseDir, "keys.json"), "{oops", "utf8");
    let items = await listProviderKeys(baseDir);
    assert.ok(items.every((i) => !i.configured));

    await writeFile(join(baseDir, "keys.json"), "null\n", "utf8");
    items = await listProviderKeys(baseDir);
    assert.ok(items.every((i) => !i.configured));

    // A subsequent setProviderKey should repair the store.
    await setProviderKey("openai", "sk-openai-1234567890", baseDir);
    const store = JSON.parse(await readFile(join(baseDir, "keys.json"), "utf8"));
    assert.equal(store.openai, "sk-openai-1234567890");
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("removeProviderKey treats a stored empty-string value as present and removes it", async () => {
  const baseDir = await makeBaseDir();
  try {
    await writeFile(join(baseDir, "keys.json"), JSON.stringify({ openai: "" }));
    assert.equal(await removeProviderKey("openai", baseDir), true);
    const store = JSON.parse(await readFile(join(baseDir, "keys.json"), "utf8"));
    assert.ok(!("openai" in store));
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("resolveProviderEnv returns only stored keys, mapped to provider env var names", async () => {
  clearProviderEnv();
  const baseDir = await makeBaseDir();
  process.env.GEMINI_API_KEY = "env-gemini-key-1234";
  try {
    await setProviderKey("openai", "sk-openai-1234567890", baseDir);
    const env = await resolveProviderEnv(baseDir);
    assert.deepEqual(env, { OPENAI_API_KEY: "sk-openai-1234567890" });
  } finally {
    delete process.env.GEMINI_API_KEY;
  }
});
