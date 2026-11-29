import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CLI = join(process.cwd(), "dist", "index.js");

test("offline doctor, sync, keys, install --dry-run, and spawn --dry-run", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-test-"));
  const env = { ...process.env, HOME: tempHome };

  try {
    // 1. Offline doctor --json
    const doc = await execFileAsync(process.execPath, [CLI, "doctor", "--json"], { env });
    const docJson = JSON.parse(doc.stdout);
    assert.equal(typeof docJson.os.platform, "string");
    assert.ok("opencode" in docJson.tools);

    // 2. Multi-engine profile compiler (sync)
    const wsFile = join(tempHome, "workspace.yaml");
    await writeFile(
      wsFile,
      [
        "name: test-ws",
        "model: openai/gpt-5-codex",
        "rules:",
        "  - Keep secrets out of git.",
        "mcp:",
        "  fs:",
        "    type: local",
        '    command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "."]',
      ].join("\n"),
      "utf8"
    );

    const syncOut = await execFileAsync(
      process.execPath,
      [CLI, "sync", "-f", wsFile, "--json"],
      { env }
    );
    const syncJson = JSON.parse(syncOut.stdout);
    assert.equal(syncJson.workspaceName, "test-ws");

    const opencodeCfg = JSON.parse(await readFile(syncJson.opencode.opencodeJsonPath, "utf8"));
    assert.equal(opencodeCfg.model, "openai/gpt-5-codex");

    const codexToml = await readFile(syncJson.codex.configTomlPath, "utf8");
    assert.match(codexToml, /model = "gpt-5-codex"/);
    assert.match(codexToml, /\[mcp_servers\.fs\]/);

    const gooseYaml = await readFile(syncJson.goose.configYamlPath, "utf8");
    assert.match(gooseYaml, /GOOSE_PROVIDER: openai/);

    // 3. BYOK key store (0600 permissions + masked list)
    await execFileAsync(
      process.execPath,
      [CLI, "keys", "set", "openai", "--key", "sk-test-secret-12345678"],
      { env }
    );
    const keysFile = join(tempHome, ".stridectl", "keys.json");
    const st = await stat(keysFile);
    assert.equal(st.mode & 0o777, 0o600);

    const keysList = await execFileAsync(process.execPath, [CLI, "keys", "list", "--json"], { env });
    const parsedKeys = JSON.parse(keysList.stdout);
    const openaiEntry = parsedKeys.find((k) => k.provider === "openai");
    assert.equal(openaiEntry.configured, true);
    assert.equal(openaiEntry.masked, "sk-t...5678");
    assert.ok(!keysList.stdout.includes("sk-test-secret-12345678"));

    // 4. Multi-engine --spawn --dry-run with fake sandbox binary (zero daemons spawned)
    const binDir = join(tempHome, ".stridectl", "bin");
    await mkdir(binDir, { recursive: true });
    const fakeCodex = join(binDir, "codex");
    await writeFile(fakeCodex, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(fakeCodex, 0o755);

    const spawnOut = await execFileAsync(
      process.execPath,
      [CLI, "run", "--spawn", "--engine", "codex", "--profile", "test-ws", "--dry-run"],
      { env }
    );
    assert.match(spawnOut.stdout, /\[dry-run\] Would spawn \[codex\]/);
    assert.ok(!spawnOut.stdout.includes("sk-test-secret-12345678"));
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("SessionView telemetry accumulator & status bar formatter (Task #327)", async () => {
  const script = `
    import assert from "node:assert/strict";
    import {
      createEmptyTelemetry,
      recordTurnTelemetry,
      summarizeSessionTelemetry,
      formatTelemetryStatus,
    } from "./src/tui/SessionView.tsx";

    let state = createEmptyTelemetry();
    assert.equal(formatTelemetryStatus(state), "tokens: 0in/0out | cost: $0.0000");

    // Turn 1 initial + updated event for same messageId (must replace, not double-count)
    state = recordTurnTelemetry(state, {
      messageId: "msg-1",
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.001,
    });
    state = recordTurnTelemetry(state, {
      messageId: "msg-1",
      inputTokens: 120,
      outputTokens: 45,
      reasoningTokens: 10,
      cacheReadTokens: 50,
      cacheWriteTokens: 0,
      costUsd: 0.0015,
    });

    // Turn 2
    state = recordTurnTelemetry(state, {
      messageId: "msg-2",
      inputTokens: 200,
      outputTokens: 80,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.0025,
    });

    const summary = summarizeSessionTelemetry(state);
    assert.equal(summary.turnCount, 2);
    assert.equal(summary.totalInputTokens, 320);
    assert.equal(summary.totalOutputTokens, 125);
    assert.equal(summary.totalCostUsd.toFixed(4), "0.0040");
    assert.equal(
      formatTelemetryStatus(state),
      "turn: 200in/80out ($0.0025) | session (2): 320in/125out ($0.0040)"
    );
  `;

  await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
  });
});
