import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CLI = join(process.cwd(), "dist", "index.js");

async function execFileAllowPartialVerify(args, options) {
  try {
    return await execFileAsync(process.execPath, args, options);
  } catch (error) {
    if (args.includes("verify") && error?.code === 2) {
      return { stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? ""), exitCode: 2 };
    }
    throw error;
  }
}
// Set STRIDECTL_TEST_WINDOWS_COMPAT=1 on a POSIX host to exercise the portable
// Windows branches without requiring a Windows runner for the unit-level checks.
const usePortableWindowsTestPath =
  process.platform === "win32" || process.env.STRIDECTL_TEST_WINDOWS_COMPAT === "1";

test("offline doctor, sync, keys, install --dry-run, and spawn --dry-run", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-test-"));
  const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome };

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
    if (process.platform !== "win32") {
      assert.equal(st.mode & 0o777, 0o600);
    }

    const keysList = await execFileAsync(process.execPath, [CLI, "keys", "list", "--json"], { env });
    const parsedKeys = JSON.parse(keysList.stdout);
    const openaiEntry = parsedKeys.find((k) => k.provider === "openai");
    assert.equal(openaiEntry.configured, true);
    assert.equal(openaiEntry.masked, "sk-t...5678");
    assert.ok(!keysList.stdout.includes("sk-test-secret-12345678"));

    // 4. Multi-engine --spawn --dry-run with fake sandbox binary (zero daemons spawned)
    if (process.platform !== "win32") {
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
    }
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

test("Co-CLI Stage 1: AIBackendAdapter discovery, delegated non-invasive auth, and doctor --json (STRIDE-C-002)", async () => {
  if (usePortableWindowsTestPath) {
    const tempHome = await mkdtemp(join(tmpdir(), "stridectl-stage1-win-"));
    const binDir = join(tempHome, ".stridectl", "bin");
    const authSecretSentinel = "sk-win-stage1-sentinel"; // swarm-review-fixture: synthetic-token
    const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome, PATH: binDir, OPENAI_API_KEY: authSecretSentinel };
    try {
      await mkdir(binDir, { recursive: true });
      const gooseDir = join(tempHome, ".config", "goose");
      await mkdir(gooseDir, { recursive: true });
      await writeFile(join(gooseDir, "config.yaml"), "GOOSE_PROVIDER: openai\n", "utf8");
      const out = await execFileAsync(process.execPath, [CLI, "doctor", "--json"], { env });
      assert.ok(!out.stdout.includes(authSecretSentinel));
      const report = JSON.parse(out.stdout);
      assert.deepEqual(report.backends.map((b) => b.id), ["opencode", "codex", "goose"]);
      const codex = report.backends.find((b) => b.id === "codex");
      assert.equal(codex.info.installed, false);
      assert.equal(codex.info.source, "none");
      assert.equal(codex.auth.delegated, true);
      assert.equal(codex.auth.state, "configured");
      assert.equal(codex.auth.method, "native_env");
      const goose = report.backends.find((b) => b.id === "goose");
      assert.equal(goose.auth.state, "configured");
      assert.equal(goose.auth.method, "native_config");
      assert.ok(goose.auth.indicators.includes("~/.config/goose/config.yaml"));
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
    return;
  }

  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-stage1-"));
  const secretSentinel = "sk-super-secret-never-expose-9999";
  const env = {
    ...process.env,
    HOME: tempHome,
    OPENAI_API_KEY: secretSentinel,
  };

  try {
    // 1. Create a fake sandbox binary for codex that prints a version string
    const binDir = join(tempHome, ".stridectl", "bin");
    await mkdir(binDir, { recursive: true });
    const fakeCodex = join(binDir, "codex");
    await writeFile(fakeCodex, '#!/bin/sh\necho "codex-test 1.2.3"\n', "utf8");
    await chmod(fakeCodex, 0o755);

    // 2. Create a native goose config file (non-invasive existence check only)
    const gooseDir = join(tempHome, ".config", "goose");
    await mkdir(gooseDir, { recursive: true });
    await writeFile(join(gooseDir, "config.yaml"), "GOOSE_PROVIDER: openai\n", "utf8");

    // 3. Run unified `stridectl doctor --json` offline
    const doc = await execFileAsync(process.execPath, [CLI, "doctor", "--json"], { env });
    assert.ok(!doc.stdout.includes(secretSentinel), "doctor output must never expose secret values");

    const parsed = JSON.parse(doc.stdout);
    assert.ok(Array.isArray(parsed.backends));
    assert.deepEqual(
      parsed.backends.map((b) => b.id),
      ["opencode", "codex", "goose"]
    );

    const codex = parsed.backends.find((b) => b.id === "codex");
    assert.equal(codex.info.installed, true);
    assert.equal(codex.info.source, "sandbox");
    assert.equal(codex.info.version, "codex-test 1.2.3");
    assert.equal(codex.auth.delegated, true);
    assert.equal(codex.auth.state, "configured");
    assert.equal(codex.auth.method, "native_env");
    assert.ok(codex.auth.indicators.includes("OPENAI_API_KEY"));

    const goose = parsed.backends.find((b) => b.id === "goose");
    assert.equal(goose.auth.delegated, true);
    assert.equal(goose.auth.state, "configured");
    assert.equal(goose.auth.method, "native_config");
    assert.ok(goose.auth.indicators.includes("~/.config/goose/config.yaml"));

    // 4. Verify Stage 2 execution, streaming normalization, cancellation, and session CLI
    const fakeStreamCodex = join(binDir, "codex");
    await writeFile(
      fakeStreamCodex,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "codex-test 1.2.3"; exit 0; fi',
        'echo \'{"type":"text","text":"hello from codex"}\'',
        'echo \'{"type":"tool_call","name":"read_file"}\'',
        'echo \'{"type":"telemetry","inputTokens":100,"outputTokens":40,"costUsd":0.0012}\'',
        "exit 0",
      ].join("\n") + "\n",
      "utf8"
    );
    await chmod(fakeStreamCodex, 0o755);

    const fakeSlowGoose = join(binDir, "goose");
    await writeFile(
      fakeSlowGoose,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "goose-test 0.9.0"; exit 0; fi\nsleep 10\n',
      "utf8"
    );
    await chmod(fakeSlowGoose, 0o755);

    const stage2Script = `
      import assert from "node:assert/strict";
      import { createBackendAdapter } from "./src/adapters/backends.ts";
      import { saveSessionRecord } from "./src/runtime/sessions.ts";

      const homeDir = process.env.HOME;
      const codexAdapter = createBackendAdapter("codex", { homeDir, env: process.env });
      const prep = await codexAdapter.prepare({ name: "demo-ws", rootDir: homeDir });
      assert.equal(prep.id, "codex");
      assert.ok(prep.configPaths[0].includes("demo-ws"));

      const exec = await codexAdapter.execute({ prompt: "say hello" });
      const events = [];
      for await (const ev of codexAdapter.stream(exec)) {
        events.push(ev);
      }
      assert.deepEqual(events.map((e) => e.type), ["text", "tool", "telemetry", "done"]);
      assert.equal(events[0].payload.text, "hello from codex");

      // Cancellation via terminate()
      const gooseAdapter = createBackendAdapter("goose", { homeDir, env: process.env });
      const slowExec = await gooseAdapter.execute({ prompt: "hang" });
      await gooseAdapter.terminate(slowExec);

      // Persist unified session record
      await saveSessionRecord({
        sessionId: exec.executionId,
        backendId: "codex",
        workspace: "demo-ws",
        status: "completed",
        startedAt: exec.startedAt,
        endedAt: new Date().toISOString(),
        eventCount: events.length,
        telemetry: { inputTokens: 100, outputTokens: 40, costUsd: 0.0012 },
      }, homeDir);
      console.log(exec.executionId);
    `;
    const s2 = await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", stage2Script], {
      cwd: process.cwd(),
      env,
    });
    const sessionId = s2.stdout.trim();
    const listOut = await execFileAsync(process.execPath, [CLI, "session", "list", "--json"], { env });
    const sessions = JSON.parse(listOut.stdout);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].sessionId, sessionId);
    assert.equal(sessions[0].telemetry.inputTokens, 100);

    const inspectOut = await execFileAsync(process.execPath, [CLI, "session", "inspect", sessionId, "--json"], { env });
    assert.equal(JSON.parse(inspectOut.stdout).backendId, "codex");
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Co-CLI Stage 3: normalized errors, bounded timeout, permission ledger, and orphan session recovery", async () => {
  if (usePortableWindowsTestPath) {
    const tempHome = await mkdtemp(join(tmpdir(), "stridectl-stage3-win-"));
    const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome };
    try {
      const script = [
        'import assert from "node:assert/strict";',
        'import { classifyBackendError } from "./src/adapters/errors.ts";',
        'import { saveSessionRecord, recordPermissionDecision } from "./src/runtime/sessions.ts";',
        'const homeDir = process.env.HOME;',
        'const rateErr = classifyBackendError("codex", "HTTP 429 Too Many Requests", 1);',
        'assert.equal(rateErr.code, "rate_limited");',
        'assert.equal(rateErr.retryable, true);',
        'await saveSessionRecord({ sessionId: "orphan-sess-win", backendId: "opencode", workspace: "ws", status: "running", pid: 2147483647, startedAt: new Date().toISOString(), endedAt: null, eventCount: 1, telemetry: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }, homeDir);',
        'const rec = await recordPermissionDecision("orphan-sess-win", { tool: "bash", decision: "once" }, homeDir);',
        'assert.equal(rec.permissions[0].decision, "once");',
      ].join("\n");
      await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: process.cwd(), env });
      const recovered = JSON.parse((await execFileAsync(process.execPath, [CLI, "session", "recover", "--json"], { env })).stdout);
      assert.equal(recovered.recoveredCount, 1);
      assert.equal(recovered.recovered[0].sessionId, "orphan-sess-win");
      assert.equal(recovered.recovered[0].status, "interrupted");
      assert.equal(recovered.recovered[0].permissions[0].decision, "once");
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
    return;
  }

  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-stage3-"));
  const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome, PATH: `${join(tempHome, ".opencode", "bin")}:${process.env.PATH || ""}` };

  try {
    const binDir = join(tempHome, ".stridectl", "bin");
    await mkdir(binDir, { recursive: true });

    // Fake user-owned OpenCode at its conventional home install path. StrideCtl-private
    // ~/.stridectl/bin is deliberately not a discovery tier for this native backend.
    const opencodeBinDir = join(tempHome, ".opencode", "bin");
    await mkdir(opencodeBinDir, { recursive: true });
    const fakeOpencode = join(opencodeBinDir, "opencode");
    await writeFile(
      fakeOpencode,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "opencode-test 1.0.0"; exit 0; fi\necho "HTTP 401 Unauthorized: login required" >&2\nexit 1\n',
      "utf8"
    );
    await chmod(fakeOpencode, 0o755);

    // Fake goose binary that hangs so bounded timeoutMs triggers
    const fakeGoose = join(binDir, "goose");
    await writeFile(
      fakeGoose,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "goose-test 0.9.0"; exit 0; fi\nsleep 10\n',
      "utf8"
    );
    await chmod(fakeGoose, 0o755);

    const stage3Script = `
      import assert from "node:assert/strict";
      import { createBackendAdapter } from "./src/adapters/backends.ts";
      import { classifyBackendError } from "./src/adapters/errors.ts";
      import { saveSessionRecord, recordPermissionDecision } from "./src/runtime/sessions.ts";

      const homeDir = process.env.HOME;

      // 1. Normalized error classification
      const rateErr = classifyBackendError("codex", "HTTP 429 Too Many Requests", 1);
      assert.equal(rateErr.code, "rate_limited");
      assert.equal(rateErr.retryable, true);

      // 2. Auth error emitted as normalized error event with delegatedAuthHint
      const oc = createBackendAdapter("opencode", { homeDir, env: process.env });
      const ocExec = await oc.execute({ prompt: "test auth" });
      const ocEvents = [];
      for await (const ev of oc.stream(ocExec)) ocEvents.push(ev);
      const authEv = ocEvents.find((e) => e.type === "error");
      assert.ok(authEv);
      assert.equal(authEv.payload.code, "auth_required");
      assert.equal(authEv.payload.delegatedAuthHint, true);

      // 3. Bounded timeoutMs cancels hanging backend and emits normalized timeout event
      const goose = createBackendAdapter("goose", { homeDir, env: process.env });
      const gExec = await goose.execute({ prompt: "hang", timeoutMs: 150 });
      const gEvents = [];
      for await (const ev of goose.stream(gExec)) gEvents.push(ev);
      const timeoutEv = gEvents.find((e) => e.type === "error" && e.payload.code === "timeout");
      assert.ok(timeoutEv);
      assert.equal(timeoutEv.payload.retryable, true);

      // 4. Unified permission ledger & orphan session setup (dead PID 999999)
      await saveSessionRecord({
        sessionId: "orphan-sess-1",
        backendId: "opencode",
        workspace: "ws-stage3",
        status: "running",
        pid: 999999,
        startedAt: new Date().toISOString(),
        endedAt: null,
        eventCount: 1,
        telemetry: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      }, homeDir);
      const withPerm = await recordPermissionDecision("orphan-sess-1", { tool: "bash", decision: "once" }, homeDir);
      assert.equal(withPerm.permissions.length, 1);
      assert.equal(withPerm.permissions[0].tool, "bash");
    `;

    await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", stage3Script], {
      cwd: process.cwd(),
      env,
    });

    // 5. CLI `stridectl session recover --json` marks orphan-sess-1 as interrupted
    const recOut = await execFileAsync(process.execPath, [CLI, "session", "recover", "--json"], { env });
    const recJson = JSON.parse(recOut.stdout);
    assert.equal(recJson.recoveredCount, 1);
    assert.equal(recJson.recovered[0].sessionId, "orphan-sess-1");
    assert.equal(recJson.recovered[0].status, "interrupted");
    assert.equal(recJson.recovered[0].permissions[0].decision, "once");
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Co-CLI Stage 4: ExecutionSupervisor concurrency, malformed JSONL resilience, permission policy, and telemetry CLI", async () => {
  if (usePortableWindowsTestPath) {
    const tempHome = await mkdtemp(join(tmpdir(), "stridectl-stage4-win-"));
    const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome };
    try {
      const script = [
        'import assert from "node:assert/strict";',
        'import { ExecutionSupervisor, evaluatePermissionPolicy } from "./src/runtime/supervisor.ts";',
        'assert.equal(evaluatePermissionPolicy({ permissions: [{ tool: "bash", decision: "once", decidedAt: "t1" }] }, "bash"), "prompt");',
        'assert.equal(evaluatePermissionPolicy({ permissions: [{ tool: "bash", decision: "always", decidedAt: "t1" }] }, "bash"), "allow");',
        'assert.equal(evaluatePermissionPolicy({ permissions: [{ tool: "bash", decision: "always", decidedAt: "t1" }, { tool: "bash", decision: "reject", decidedAt: "t2" }] }, "bash"), "deny");',
        'const adapter = { id: "codex", async discover() { return { id: "codex", installed: true, binaryPath: null, source: "none", version: null, headlessCapabilities: [] }; }, async checkAuthentication() { return { state: "unconfigured", delegated: true, method: "none", indicators: [] }; }, async prepare() { return { id: "codex", configPaths: [] }; }, async execute() { return { executionId: "win-stage4", backendId: "codex", startedAt: new Date().toISOString() }; }, async *stream() { await new Promise((resolve) => setTimeout(resolve, 80)); yield { type: "telemetry", payload: { inputTokens: 250, outputTokens: 75, costUsd: 0.003 }, timestamp: new Date().toISOString() }; yield { type: "done", payload: { exitCode: 0 }, timestamp: new Date().toISOString() }; }, async terminate() {} };',
        'const supervisor = new ExecutionSupervisor({ maxConcurrent: 1, homeDir: process.env.HOME });',
        'const first = supervisor.run(adapter, { prompt: "portable supervisor test" });',
        'await new Promise((resolve) => setTimeout(resolve, 15));',
        'assert.equal(supervisor.activeCount, 1);',
        'await assert.rejects(() => supervisor.run(adapter, { prompt: "blocked" }), /concurrency_limit_exceeded:1\\/1/);',
        'const result = await first;',
        'assert.equal(result.session.status, "completed");',
        'assert.equal(result.session.telemetry.inputTokens, 250);',
        'assert.equal(result.session.telemetry.outputTokens, 75);',
        'assert.equal(result.session.telemetry.costUsd, 0.003);',
        'assert.equal(supervisor.getHealth().totalCompleted, 1);',
        'assert.equal(supervisor.getHealth().totalFailed, 0);',
        'assert.equal(supervisor.activeCount, 0);',
      ].join("\n");
      await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: process.cwd(), env });
      const telemetry = JSON.parse((await execFileAsync(process.execPath, [CLI, "telemetry", "--json"], { env })).stdout);
      assert.equal(telemetry.sessionCount, 1);
      assert.equal(telemetry.totalInputTokens, 250);
      assert.equal(telemetry.totalOutputTokens, 75);
      assert.equal(telemetry.totalCostUsd, 0.003);
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
    return;
  }

  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-stage4-"));
  const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome };

  try {
    const binDir = join(tempHome, ".stridectl", "bin");
    await mkdir(binDir, { recursive: true });

    // Fake codex binary emitting malformed JSONL + valid telemetry
    const fakeCodex = join(binDir, "codex");
    await writeFile(
      fakeCodex,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "codex-test 1.2.3"; exit 0; fi',
        'echo "{malformed-json-line"',
        'echo \'{"type":"telemetry","inputTokens":250,"outputTokens":75,"costUsd":0.003}\'',
        "exit 0",
      ].join("\n") + "\n",
      "utf8"
    );
    await chmod(fakeCodex, 0o755);

    // Fake slow goose binary to test concurrency limit + shutdownAll()
    const fakeGoose = join(binDir, "goose");
    await writeFile(
      fakeGoose,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "goose-test 0.9.0"; exit 0; fi\nsleep 10\n',
      "utf8"
    );
    await chmod(fakeGoose, 0o755);

    const stage4Script = `
      import assert from "node:assert/strict";
      import { createBackendAdapter } from "./src/adapters/backends.ts";
      import { ExecutionSupervisor, evaluatePermissionPolicy } from "./src/runtime/supervisor.ts";

      const homeDir = process.env.HOME;

      // 1. Permission policy evaluation
      assert.equal(evaluatePermissionPolicy({ permissions: [{ tool: "bash", decision: "once", decidedAt: "t1" }] }, "bash"), "prompt");
      assert.equal(evaluatePermissionPolicy({ permissions: [{ tool: "bash", decision: "always", decidedAt: "t1" }] }, "bash"), "allow");
      assert.equal(evaluatePermissionPolicy({ permissions: [{ tool: "bash", decision: "always", decidedAt: "t1" }, { tool: "bash", decision: "reject", decidedAt: "t2" }] }, "bash"), "deny");

      // 2. Supervised run handles malformed JSONL gracefully and aggregates telemetry
      const supervisor = new ExecutionSupervisor({ maxConcurrent: 1, homeDir });
      const codex = createBackendAdapter("codex", { homeDir, env: process.env });
      const res = await supervisor.run(codex, { prompt: "hi", workspace: { name: "prod-ws", rootDir: homeDir } });
      assert.equal(res.session.status, "completed");
      assert.equal(res.session.telemetry.inputTokens, 250);
      assert.equal(res.session.telemetry.outputTokens, 75);
      assert.equal(res.events[0].type, "text");

      // 3. Concurrency limit enforcement + graceful shutdownAll()
      const goose = createBackendAdapter("goose", { homeDir, env: process.env });
      const runningPromise = supervisor.run(goose, { prompt: "slow" });
      // Wait briefly for execution to register as active
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(supervisor.activeCount, 1);
      await assert.rejects(() => supervisor.run(codex, { prompt: "blocked" }), /concurrency_limit_exceeded:1\\/1/);
      await supervisor.shutdownAll();
      await runningPromise;
      assert.equal(supervisor.activeCount, 0);
    `;

    await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", stage4Script], {
      cwd: process.cwd(),
      env,
    });

    // 4. Unified `stridectl telemetry --json` CLI aggregation
    const telOut = await execFileAsync(process.execPath, [CLI, "telemetry", "--json"], { env });
    const tel = JSON.parse(telOut.stdout);
    assert.equal(tel.sessionCount, 2);
    assert.equal(tel.totalInputTokens, 250);
    assert.equal(tel.totalOutputTokens, 75);
    assert.equal(tel.totalCostUsd, 0.003);
    assert.equal(tel.byBackend.codex, 1);
    assert.equal(tel.byBackend.goose, 1);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Co-CLI Stage 5: 3-backend conformance, execution-boundary permission gate, atomic session writes, and supervisor health", async () => {
  if (usePortableWindowsTestPath) {
    const tempHome = await mkdtemp(join(tmpdir(), "stridectl-stage5-win-"));
    const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome };
    try {
      const script = [
        'import assert from "node:assert/strict";',
        'import { createBackendAdapter } from "./src/adapters/backends.ts";',
        'import { ExecutionSupervisor } from "./src/runtime/supervisor.ts";',
        'import { saveSessionRecord, getSessionRecord } from "./src/runtime/sessions.ts";',
        'const homeDir = process.env.HOME;',
        'const supervisor = new ExecutionSupervisor({ maxConcurrent: 4, homeDir });',
        'const codex = createBackendAdapter("codex", { homeDir, env: process.env });',
        'await assert.rejects(() => supervisor.run(codex, { prompt: "blocked" }, { permissionGate: { requiredTools: ["bash"], session: { permissions: [{ tool: "bash", decision: "reject", decidedAt: "t1" }] } } }), /permission_denied:bash/);',
        'assert.equal(supervisor.getHealth().activeCount, 0);',
        'assert.equal(supervisor.getHealth().totalCompleted, 0);',
        'await Promise.all(Array.from({ length: 8 }, (_, idx) => saveSessionRecord({ sessionId: "atomic-test", backendId: "opencode", workspace: "ws", status: "completed", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), eventCount: idx + 1, telemetry: { inputTokens: idx, outputTokens: idx, costUsd: 0 } }, homeDir)));',
        'const finalRec = await getSessionRecord("atomic-test", homeDir);',
        'assert.equal(finalRec.sessionId, "atomic-test");',
        'assert.equal(typeof finalRec.eventCount, "number");',
      ].join("\n");
      await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: process.cwd(), env, timeout: 60_000 });
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
    return;
  }

  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-stage5-"));
  const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome, PATH: `${join(tempHome, ".opencode", "bin")}:${process.env.PATH || ""}` };

  try {
    const binDir = join(tempHome, ".stridectl", "bin");
    await mkdir(binDir, { recursive: true });

    // Create 3 fake native backends with distinct JSONL/text output variants
    for (const [bin, body] of [
      [
        "opencode",
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "opencode 1.1.0"; exit 0; fi\nprintf \'{"type":"tool_use","tool":"grep"}\\n{"type":"usage","inputTokens":50,"outputTokens":20,"costUsd":0.001}\\n\'\n',
      ],
      [
        "codex",
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex 2.0.0"; exit 0; fi\nprintf \'{"type":"text","content":"codex reply"}\\n\'\n',
      ],
      [
        "goose",
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "goose 0.9.5"; exit 0; fi\nprintf "plain goose output"\n',
      ],
    ]) {
      const p = bin === "opencode" ? join(tempHome, ".opencode", "bin", bin) : join(binDir, bin);
      if (bin === "opencode") await mkdir(join(tempHome, ".opencode", "bin"), { recursive: true });
      await writeFile(p, body, "utf8");
      await chmod(p, 0o755);
    }

    const stage5Script = `
      import assert from "node:assert/strict";
      import { createBackendAdapter, DEFAULT_BACKEND_IDS } from "./src/adapters/backends.ts";
      import { ExecutionSupervisor } from "./src/runtime/supervisor.ts";
      import { saveSessionRecord, getSessionRecord } from "./src/runtime/sessions.ts";

      const homeDir = process.env.HOME;
      const supervisor = new ExecutionSupervisor({ maxConcurrent: 4, homeDir });

      // 1. Conformance across all 3 backends (opencode, codex, goose)
      for (const id of DEFAULT_BACKEND_IDS) {
        const adapter = createBackendAdapter(id, { homeDir, env: process.env });
        const info = await adapter.discover();
        assert.equal(info.installed, true, id + " should be discovered");
        const res = await supervisor.run(adapter, { prompt: "conformance " + id });
        assert.equal(res.session.status, "completed", id + " should complete");
        assert.equal(typeof res.session.durationMs, "number");
        assert.equal(res.events.at(-1).type, "done");
      }

      // 2. Execution-boundary permission gate refuses rejected tool before spawning
      const codex = createBackendAdapter("codex", { homeDir, env: process.env });
      await assert.rejects(
        () =>
          supervisor.run(
            codex,
            { prompt: "run shell" },
            {
              permissionGate: {
                requiredTools: ["bash"],
                session: { permissions: [{ tool: "bash", decision: "reject", decidedAt: "t1" }] },
              },
            }
          ),
        /permission_denied:bash/
      );

      // 3. Supervisor operational health metrics
      const health = supervisor.getHealth();
      assert.equal(health.activeCount, 0);
      assert.equal(health.totalCompleted, 3);
      assert.equal(health.totalFailed, 0);

      // 4. Atomic concurrent session writes stay valid JSON
      await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          saveSessionRecord(
            {
              sessionId: "atomic-test",
              backendId: "opencode",
              workspace: "ws",
              status: "completed",
              startedAt: new Date().toISOString(),
              endedAt: new Date().toISOString(),
              eventCount: idx + 1,
              telemetry: { inputTokens: idx, outputTokens: idx, costUsd: 0 },
            },
            homeDir
          )
        )
      );
      const finalRec = await getSessionRecord("atomic-test", homeDir);
      assert.equal(finalRec.sessionId, "atomic-test");
      assert.equal(typeof finalRec.eventCount, "number");
    `;

    await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", stage5Script], {
      cwd: process.cwd(),
      env,
      timeout: 60_000,
    });
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Co-CLI Stage 6: end-to-end release readiness, failure injection, 0600 permissions, and secret-leakage audit", async () => {
  if (usePortableWindowsTestPath) {
    const tempHome = await mkdtemp(join(tmpdir(), "stridectl-stage6-win-"));
    const secretSentinel = "sk-stage6-win-sentinel-never-leak"; // swarm-review-fixture: synthetic-token
    const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome, OPENAI_API_KEY: secretSentinel };
    try {
      const script = [
        'import { saveSessionRecord } from "./src/runtime/sessions.ts";',
        'await saveSessionRecord({ sessionId: "stage6-windows-audit", backendId: "codex", workspace: "rel-ws", status: "failed", pid: null, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), eventCount: 1, telemetry: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }, process.env.HOME);',
      ].join("\n");
      await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: process.cwd(), env });
      const argsList = [
        [CLI, "doctor", "--json"],
        [CLI, "session", "list", "--json"],
        [CLI, "session", "inspect", "stage6-windows-audit", "--json"],
        [CLI, "telemetry", "--json"],
        [CLI, "verify", "--json"],
      ];
      for (const args of argsList) {
        const out = await execFileAllowPartialVerify(args, { env });
        assert.ok(!out.stdout.includes(secretSentinel), "secret leaked in " + args.join(" "));
      }
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
    return;
  }

  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-stage6-"));
  const secretSentinel = "sk-stage6-sentinel-must-never-leak-7777";
  const env = {
    ...process.env,
    HOME: tempHome,
    OPENAI_API_KEY: secretSentinel,
  };

  try {
    const binDir = join(tempHome, ".stridectl", "bin");
    await mkdir(binDir, { recursive: true });

    // Fake backend that fails abruptly with exit code 137 (SIGKILL-style)
    const fakeCrashCodex = join(binDir, "codex");
    await writeFile(
      fakeCrashCodex,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex 2.0.0"; exit 0; fi\necho "fatal crash" >&2\nexit 137\n',
      "utf8"
    );
    await chmod(fakeCrashCodex, 0o755);

    const stage6Script = `
      import assert from "node:assert/strict";
      import { stat } from "node:fs/promises";
      import { join } from "node:path";
      import { createBackendAdapter } from "./src/adapters/backends.ts";
      import { ExecutionSupervisor } from "./src/runtime/supervisor.ts";
      import { getSessionsDir } from "./src/runtime/sessions.ts";

      const homeDir = process.env.HOME;
      const supervisor = new ExecutionSupervisor({ maxConcurrent: 2, homeDir });
      const codex = createBackendAdapter("codex", { homeDir, env: process.env });

      // 1. Abrupt failure injection records status=failed and non-zero exit
      const res = await supervisor.run(codex, { prompt: "crash test", workspace: { name: "rel-ws", rootDir: homeDir } });
      assert.equal(res.session.status, "failed");
      assert.equal(supervisor.getHealth().totalFailed, 1);

      // 2. Verify 0600 file permissions on persisted session file
      const sessFile = join(getSessionsDir(homeDir), res.session.sessionId + ".json");
      const st = await stat(sessFile);
      assert.equal(st.mode & 0o777, 0o600);
      console.log(res.session.sessionId);
    `;

    const s6 = await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", stage6Script], {
      cwd: process.cwd(),
      env,
    });
    const crashedSessionId = s6.stdout.trim();

    // 3. Secret-leakage audit across all read-only CLI surfaces
    for (const args of [
      [CLI, "doctor", "--json"],
      [CLI, "session", "list", "--json"],
      [CLI, "session", "inspect", crashedSessionId, "--json"],
      [CLI, "telemetry", "--json"],
      [CLI, "verify", "--json"],
    ]) {
      const out = await execFileAllowPartialVerify(args, { env });
      assert.ok(!out.stdout.includes(secretSentinel), `secret leaked in ${args.join(" ")}`);
      if (args.includes("verify")) {
        const v = JSON.parse(out.stdout);
        assert.equal(v.overallPass, v.overallStatus === "passed");
        assert.ok(["passed", "partial"].includes(v.overallStatus));
        assert.deepEqual(Object.keys(v.backends), ["opencode", "codex", "goose"]);
        assert.equal(v.backends.codex.status, "passed");
      }
    }
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("STRIDECTL-SESSION-PRUNE-001: offline session prune dry-run, apply, retention, safety, recovery, and permissions", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-prune-"));
  const outsideDir = await mkdtemp(join(tmpdir(), "stridectl-outside-"));
  const secretSentinel = "sk-prune-secret-sentinel-99999";
  const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome, OPENAI_API_KEY: secretSentinel };

  const sessionsDir = join(tempHome, ".stridectl", "sessions");
  const prunedDir = join(sessionsDir, ".pruned");
  await mkdir(sessionsDir, { recursive: true, mode: 0o700 });

  const now = Date.now();
  const isoAgo = (ms) => new Date(now - ms).toISOString();
  const DAY = 86_400_000;

  const makeSession = (sessionId, status, ageMs, extra = {}) => ({
    sessionId,
    backendId: "opencode",
    workspace: "/tmp/ws",
    status,
    startedAt: isoAgo(ageMs + 60_000),
    endedAt: status === "running" ? null : isoAgo(ageMs),
    eventCount: 3,
    telemetry: { inputTokens: 10, outputTokens: 5, costUsd: 0.001 },
    ...extra,
  });

  try {
    // Seed sessions: old completed, recent completed, running, cancelled, interrupted, failed
    const oldCompleted = makeSession("ses-old-completed", "completed", 45 * DAY);
    const recentCompleted = makeSession("ses-recent-completed", "completed", 2 * DAY);
    const oldRunning = makeSession("ses-old-running", "running", 60 * DAY, { pid: 999999 });
    const oldCancelled = makeSession("ses-old-cancelled", "cancelled", 60 * DAY);
    const oldInterrupted = makeSession("ses-old-interrupted", "interrupted", 60 * DAY);
    const oldFailed = makeSession("ses-old-failed", "failed", 60 * DAY);
    const collisionSession = makeSession("ses-collision", "completed", 50 * DAY);

    for (const rec of [
      oldCompleted,
      recentCompleted,
      oldRunning,
      oldCancelled,
      oldInterrupted,
      oldFailed,
      collisionSession,
    ]) {
      await writeFile(join(sessionsDir, `${rec.sessionId}.json`), `${JSON.stringify(rec, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    }

    // Seed a concurrent *.tmp file in sessionsDir (must be ignored)
    await writeFile(join(sessionsDir, "ses-inflight.json.1234.abcd.tmp"), '{"partial":true', {
      encoding: "utf8",
      mode: 0o600,
    });

    // Seed an outside target + symlink inside sessionsDir (must be skipped on POSIX)
    const outsideFile = join(outsideDir, "escape.json");
    await writeFile(outsideFile, `${JSON.stringify(makeSession("ses-symlink", "completed", 90 * DAY))}\n`, "utf8");
    let symlinkCreated = false;
    try {
      await symlink(outsideFile, join(sessionsDir, "ses-symlink.json"));
      symlinkCreated = true;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      const expectedWindowsPolicyError = process.platform === "win32" && ["EPERM", "EACCES", "ENOTSUP", "UNKNOWN"].includes(String(code));
      if (!expectedWindowsPolicyError) throw error;
    }

    // Seed pre-existing archive for collision test + stale .tmp in .pruned for crash recovery
    await mkdir(prunedDir, { recursive: true, mode: 0o700 });
    const preExistingArchive = { ...collisionSession, workspace: "/preserved-original-archive" };
    await writeFile(join(prunedDir, "ses-collision.json"), `${JSON.stringify(preExistingArchive, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const staleTmpRec = makeSession("ses-recovered-tmp", "completed", 40 * DAY);
    await writeFile(join(sessionsDir, "ses-recovered-tmp.json"), `${JSON.stringify(staleTmpRec, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await writeFile(
      join(prunedDir, "ses-recovered-tmp.json.4242.deadbeef.tmp"),
      `${JSON.stringify(staleTmpRec, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 }
    );

    // 1. Default dry-run (no --apply): reports candidates, mutates nothing, no secret leakage
    const dryOut = await execFileAsync(process.execPath, [CLI, "session", "prune", "--json"], { env });
    assert.ok(!dryOut.stdout.includes(secretSentinel), "secret leaked in dry-run prune output");
    const dryJson = JSON.parse(dryOut.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.olderThan, "30d");
    assert.deepEqual(dryJson.archived, []);
    assert.ok(dryJson.candidates.includes("ses-old-completed"));
    assert.ok(!dryJson.candidates.includes("ses-recent-completed"));
    assert.ok(!dryJson.candidates.includes("ses-old-running"));
    assert.ok(!dryJson.candidates.includes("ses-old-cancelled"));
    assert.ok(!dryJson.candidates.includes("ses-old-interrupted"));
    assert.ok(!dryJson.candidates.includes("ses-old-failed"));
    if (symlinkCreated) {
      assert.ok(dryJson.skipped.some((s) => s.sessionId === "ses-symlink" && s.reason === "symlink_outside_sessions_dir"));
    }
    // Original file still present after dry-run
    await stat(join(sessionsDir, "ses-old-completed.json"));

    // 2. Invalid / zero / negative --older-than and conflicting flags fail closed (exit 1)
    for (const badArgs of [
      [CLI, "session", "prune", "--older-than", "0d"],
      [CLI, "session", "prune", "--older-than", "-5d"],
      [CLI, "session", "prune", "--older-than", "30"],
      [CLI, "session", "prune", "--older-than", "abc"],
      [CLI, "session", "prune", "--dry-run", "--apply"],
    ]) {
      await assert.rejects(
        () => execFileAsync(process.execPath, badArgs, { env }),
        (err) => err.code === 1
      );
    }

    // 3. Valid --older-than units (2h, 15m, 45s) accepted in dry-run
    for (const unitSpec of ["7d", "2h", "15m", "45s"]) {
      const uOut = await execFileAsync(
        process.execPath,
        [CLI, "session", "prune", "--older-than", unitSpec, "--json"],
        { env }
      );
      const uJson = JSON.parse(uOut.stdout);
      assert.equal(uJson.olderThan, unitSpec);
    }

    // 4. --apply: archives old completed, recovers stale .tmp, preserves collision, skips non-completed/symlink/tmp
    const applyOut = await execFileAsync(
      process.execPath,
      [CLI, "session", "prune", "--older-than", "30d", "--apply", "--json"],
      { env }
    );
    assert.ok(!applyOut.stdout.includes(secretSentinel), "secret leaked in apply prune output");
    const applyJson = JSON.parse(applyOut.stdout);
    assert.equal(applyJson.dryRun, false);
    assert.deepEqual(applyJson.errors, []);
    assert.deepEqual(applyJson.archived, ["ses-old-completed"]);
    assert.deepEqual(applyJson.recoveredTmp, ["ses-recovered-tmp"]);
    assert.ok(applyJson.skipped.some((s) => s.sessionId === "ses-collision" && s.reason === "already_archived"));

    // Verify archived file exists with 0600 permissions and full JSON preserved; source unlinked
    const archivedPath = join(prunedDir, "ses-old-completed.json");
    const archivedStat = await stat(archivedPath);
    const prunedDirStat = await stat(prunedDir);
    if (process.platform !== "win32") {
      assert.equal(archivedStat.mode & 0o777, 0o600);
      assert.equal(prunedDirStat.mode & 0o777, 0o700);
    }
    assert.deepEqual(JSON.parse(await readFile(archivedPath, "utf8")), oldCompleted);
    await assert.rejects(() => lstat(join(sessionsDir, "ses-old-completed.json")));

    // Verify stale .tmp was recovered into .pruned/ and its source unlinked
    const recoveredPath = join(prunedDir, "ses-recovered-tmp.json");
    assert.deepEqual(JSON.parse(await readFile(recoveredPath, "utf8")), staleTmpRec);
    await assert.rejects(() => lstat(join(sessionsDir, "ses-recovered-tmp.json")));

    // Verify collision archive was NOT overwritten
    const preservedCollision = JSON.parse(await readFile(join(prunedDir, "ses-collision.json"), "utf8"));
    assert.equal(preservedCollision.workspace, "/preserved-original-archive");

    // Verify non-completed, recent, *.tmp, and symlink target outside sessionsDir remain intact
    for (const kept of [
      "ses-recent-completed.json",
      "ses-old-running.json",
      "ses-old-cancelled.json",
      "ses-old-interrupted.json",
      "ses-old-failed.json",
      "ses-inflight.json.1234.abcd.tmp",
    ]) {
      await stat(join(sessionsDir, kept));
    }
    await stat(outsideFile);

    // 5. Idempotent re-run: 0 newly archived, 0 errors
    const rerunOut = await execFileAsync(
      process.execPath,
      [CLI, "session", "prune", "--older-than", "30d", "--apply", "--json"],
      { env }
    );
    const rerunJson = JSON.parse(rerunOut.stdout);
    assert.deepEqual(rerunJson.archived, []);
    assert.deepEqual(rerunJson.recoveredTmp, []);
    assert.deepEqual(rerunJson.errors, []);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test("STRIDECTL-STORAGE-001: cross-platform ConversationStore CRUD, SHA-256 integrity, and tamper detection", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-storage-"));
  try {
    const script = `
      import assert from "node:assert/strict";
      import { stat, writeFile } from "node:fs/promises";
      import { join } from "node:path";
      import { ConversationStore, CONVERSATION_STORE_SCHEMA_VERSION } from "./src/runtime/storage.ts";

      (async () => {
      const home = process.env.TEST_STORAGE_HOME;
      const store = new ConversationStore(home);
      await store.init();

      const initCheck = await store.checkIntegrity();
      assert.equal(initCheck.valid, true);
      assert.equal(initCheck.schemaVersion, CONVERSATION_STORE_SCHEMA_VERSION);

      // Conversations + messages + messageCount
      const conv = await store.createConversation("conv-1", { name: "Storage Test" });
      assert.equal(conv.id, "conv-1");
      await store.addMessage("conv-1", {
        id: "msg-1",
        conversationId: "conv-1",
        role: "user",
        content: "hello storage",
        timestamp: new Date().toISOString(),
      });
      const updatedConv = await store.getConversation("conv-1");
      assert.equal(updatedConv?.messageCount, 1);
      const msgs = await store.getMessages("conv-1");
      assert.equal(msgs.length, 1);

      // Session metadata, thinking effort, quota records
      await store.setSessionMeta("active_repo", "stridectl");
      assert.equal(await store.getSessionMeta("active_repo"), "stridectl");

      await store.addThinkingEffort({
        id: "te-1",
        conversationId: "conv-1",
        model: "nemotron",
        effortLevel: "medium",
        costUsd: 0,
        tokenCount: 1200,
        decidedAt: new Date().toISOString(),
      });
      assert.equal((await store.getAllThinkingEffort()).length, 1);

      await store.setQuotaRecord("opencode-console-nvidia", {
        key: "opencode-console-nvidia",
        used: 1,
        limit: 1000,
        resetAt: null,
        unit: "requests",
      });
      const qr = await store.getQuotaRecord("opencode-console-nvidia");
      assert.equal(qr?.used, 1);

      // Verify SHA-256 integrity passes after writes
      const postCheck = await store.checkIntegrity();
      assert.equal(postCheck.valid, true);

      // POSIX permissions check
      if (process.platform !== "win32") {
        assert.equal((await stat(store.storageDir)).mode & 0o777, 0o700);
        assert.equal((await stat(join(store.storageDir, "conversations.json"))).mode & 0o777, 0o600);
      }

      // Tamper detection: modifying conversations.json directly invalidates integrity digest
      await writeFile(join(store.storageDir, "conversations.json"), "[]\\n", "utf8");
      const tamperCheck = await store.checkIntegrity();
      assert.equal(tamperCheck.valid, false);
      assert.ok(tamperCheck.errors.includes("integrity_digest_mismatch"));
      })().catch((err) => { console.error(err); process.exit(1); });
    `;
    await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      env: { ...process.env, TEST_STORAGE_HOME: tempHome },
      timeout: 60_000,
    });
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("STRIDECTL-SESSION-CONTEXT-001: project-isolated SessionContextManager lifecycle, reconstruction, and archival", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-context-"));
  try {
    const script = `
      import assert from "node:assert/strict";
      import { SessionContextManager } from "./src/runtime/context.ts";
      import { ConversationStore } from "./src/runtime/storage.ts";

      (async () => {
        const home = process.env.TEST_CONTEXT_HOME;
        let clock = Date.parse("2026-10-01T00:00:00.000Z");
        const mgr = new SessionContextManager({ homeDir: home, nowMs: () => clock });

        const ctxA = await mgr.createContext("/work/project-a", "opencode", { sessionId: "ctx-a1", projectId: "proj-a" });
        const ctxB = await mgr.createContext("/work/project-b", "codex", { sessionId: "ctx-b1", projectId: "proj-b" });
        assert.equal(ctxA.status, "active");
        assert.equal(ctxA.projectId, "proj-a");

        // Project isolation
        const listA = await mgr.listContexts("proj-a");
        assert.equal(listA.length, 1);
        assert.equal(listA[0]?.sessionId, "ctx-a1");

        // Add message + simulate restart with fresh SessionContextManager instance
        const store = new ConversationStore(home);
        await store.addMessage("ctx-a1", {
          id: "m1",
          conversationId: "ctx-a1",
          role: "user",
          content: "persist across restart",
          timestamp: new Date(clock).toISOString(),
        });

        clock += 60_000;
        const restartedMgr = new SessionContextManager({ homeDir: home, nowMs: () => clock });
        const reconstructed = await restartedMgr.reconstructContext("ctx-a1");
        assert.equal(reconstructed.status, "reconstructed");
        assert.equal(reconstructed.eventCount, 1);
        assert.equal(reconstructed.projectId, "proj-a");

        // Resume touches lastActivityAt
        const resumed = await restartedMgr.resumeContext("ctx-a1");
        assert.equal(resumed.status, "active");
        assert.equal(resumed.lastActivityAt, new Date(clock).toISOString());

        // Expire ctxA (marks completed + expiresAt), leave ctxB active
        const expired = await restartedMgr.expireContext("ctx-a1");
        assert.equal(expired.status, "expired");
        assert.ok(expired.expiresAt);

        // Advance clock 45 days and archive expired contexts
        clock += 45 * 86_400_000;
        const dryRes = await restartedMgr.archiveExpiredContexts({ olderThan: "30d", dryRun: true });
        assert.deepEqual(dryRes.candidates, ["ctx-a1"]);
        const applyRes = await restartedMgr.archiveExpiredContexts({ olderThan: "30d", dryRun: false });
        assert.deepEqual(applyRes.archived, ["ctx-a1"]);
        assert.deepEqual(applyRes.errors, []);
        // Active ctxB remains unarchived
        assert.ok((await restartedMgr.getContext("ctx-b1")) !== null);
      })().catch((err) => { console.error(err); process.exit(1); });
    `;
    await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      env: { ...process.env, TEST_CONTEXT_HOME: tempHome },
      timeout: 60_000,
    });
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});


test("STRIDECTL-QUOTA-ROTATION-001: read-only plan, eligible local claim, outcome recording, and cursor recovery", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-quota-cli-"));
  const stateDir = join(tempHome, "scheduler-state");
  const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome };
  try {
    // Keep this CLI contract test independent of the CI host's transient load/memory.
    const resourceGatePreload = join(tempHome, "resource-gate-test-host.mjs");
    await writeFile(resourceGatePreload, [
      'import os from "node:os";',
      "os.freemem = () => 4 * 1024 * 1024 * 1024;",
      "os.loadavg = () => [0, 0, 0];",
      "",
    ].join("\n"), "utf8");
    env.NODE_OPTIONS = [
      process.env.NODE_OPTIONS,
      `--import=${pathToFileURL(resourceGatePreload).href}`,
    ].filter(Boolean).join(" ");

    const now = Date.now();
    const verifiedAt = new Date(now - 60_000).toISOString();
    const observedAt = new Date(now).toISOString();
    const resetAt = new Date(now + 60 * 60 * 1000).toISOString();
    const evidence = {
      source: "provider_documentation",
      reference: "offline CLI fixture documentation",
      verified_at: verifiedAt,
    };
    const policyFile = join(tempHome, "policies.json");
    const observationFile = join(tempHome, "observations.json");
    const registryFile = join(tempHome, "registry.json");

    await writeFile(policyFile, JSON.stringify({
      "cli-pool": {
        schema_version: 1,
        pool_id: "cli-pool",
        quotaWindow: {
          kind: "rolling",
          period: { value: 1, unit: "days" },
          scope: "cli-project",
          evidence,
        },
        hardLimit: {
          kind: "finite",
          value: 100,
          unit: "requests",
          dimension: "requests-per-day",
          scope: "cli-project",
          evidence,
        },
        reservePolicy: { kind: "none", evidence },
        observationMaxAge: { value: 15, unit: "minutes", evidence },
        unknownQuotaPolicy: "fail_closed",
        resetSource: {
          kind: "provider_timestamp",
          provider: "CliFixtureProvider",
          field: "reset_at",
          evidence,
        },
      },
    }, null, 2));
    const policyMap = JSON.parse(await readFile(policyFile, "utf8"));
    policyMap["cli-pool-2"] = structuredClone(policyMap["cli-pool"]);
    policyMap["cli-pool-2"].pool_id = "cli-pool-2";
    await writeFile(policyFile, JSON.stringify(policyMap, null, 2));

    await writeFile(observationFile, JSON.stringify({
      "cli-pool": {
        pool_id: "cli-pool",
        quota_dimension: "requests-per-day",
        source: "provider",
        observed_at: observedAt,
        remaining: { value: 75, unit: "requests", scope: "cli-project" },
        limit: { value: 100, unit: "requests", scope: "cli-project" },
        reset_at: resetAt,
        reset_source: { provider: "CliFixtureProvider", field: "reset_at" },
        quality: "valid",
      },
    }, null, 2));
    const observationMap = JSON.parse(await readFile(observationFile, "utf8"));
    observationMap["cli-pool-2"] = structuredClone(observationMap["cli-pool"]);
    observationMap["cli-pool-2"].pool_id = "cli-pool-2";
    await writeFile(observationFile, JSON.stringify(observationMap, null, 2));

    await writeFile(registryFile, JSON.stringify([
      {
        pool: "cli-pool",
        executor: "fixture",
        cadence: "rate_limit_only",
        billingGuard: false,
        limitKnown: true,
        maxConcurrency: 1,
      },
      {
        pool: "cli-pool-2",
        executor: "fixture",
        cadence: "rate_limit_only",
        billingGuard: false,
        limitKnown: true,
        maxConcurrency: 1,
      },
    ], null, 2));

    // A strict v1 plan uses file inputs but does not initialize or mutate cursor state.
    const planResult = await execFileAsync(process.execPath, [
      CLI, "quota", "plan", "--workloads", "1",
      "--registry-file", registryFile,
      "--policy-file", policyFile,
      "--observation-file", observationFile,
      "--json",
    ], { env });
    const plan = JSON.parse(planResult.stdout);
    assert.equal(plan.assignments.length, 1);
    assert.equal(plan.assignments[0].pool, "cli-pool");
    await assert.rejects(() => stat(stateDir));

    // Recovery explicitly initializes the cursor snapshot.
    const recovered = await execFileAsync(process.execPath, [
      CLI, "quota", "recover", "--state-dir", stateDir, "--json",
    ], { env });
    assert.equal(JSON.parse(recovered.stdout).cursor.generation, 0);
    const cursorView = await execFileAsync(process.execPath, [
      CLI, "quota", "cursor", "--state-dir", stateDir, "--json",
    ], { env });
    assert.equal(JSON.parse(cursorView.stdout).cursor.generation, 0);
    assert.equal(JSON.parse(cursorView.stdout).recoveryRequired, false);
    const cursorPath = join(stateDir, "cursor.json");
    const cursorBeforePlan = await readFile(cursorPath, "utf8");

    // A subsequent plan with a manual --last-pool override is still read-only.
    const secondPlan = await execFileAsync(process.execPath, [
      CLI, "quota", "plan", "--workloads", "1",
      "--registry-file", registryFile,
      "--policy-file", policyFile,
      "--observation-file", observationFile,
      "--last-pool", "removed-pool",
      "--state-dir", stateDir,
      "--json",
    ], { env });
    assert.equal(JSON.parse(secondPlan.stdout).assignments[0].pool, "cli-pool");
    assert.equal(await readFile(cursorPath, "utf8"), cursorBeforePlan);

    // Finite pools cannot be claimed without current quota evidence.
    await assert.rejects(
      () => execFileAsync(process.execPath, [
        CLI, "quota", "claim", "dispatch-missing-evidence",
        "--pool", "cli-pool",
        "--expected-generation", "0",
        "--policy-file", policyFile,
        "--state-dir", stateDir,
        "--billing-allowed",
        "--executor-available",
        "--json",
      ], { env }),
      (error) => error.code === 1 && String(error.stderr).includes("pool_not_eligible")
    );

    // Claim explicitly commits the local pool choice; it does not launch an executor.
    const claim = await execFileAsync(process.execPath, [
      CLI, "quota", "claim", "dispatch-cli-001",
      "--pool", "cli-pool",
      "--expected-generation", "0",
      "--policy-file", policyFile,
      "--observation-file", observationFile,
      "--state-dir", stateDir,
      "--billing-allowed",
      "--executor-available",
      "--json",
    ], { env });
    const claimJson = JSON.parse(claim.stdout);
    assert.equal(claimJson.committed, true);
    assert.equal(claimJson.idempotent, false);
    assert.equal(claimJson.cursor.generation, 1);
    assert.equal(claimJson.cursor.last_pool, "cli-pool");

    // The next read-only plan consumes the journal cursor and starts after cli-pool.
    const persistedPlan = await execFileAsync(process.execPath, [
      CLI, "quota", "plan", "--workloads", "1",
      "--registry-file", registryFile,
      "--policy-file", policyFile,
      "--observation-file", observationFile,
      "--state-dir", stateDir,
      "--json",
    ], { env });
    const persistedPlanJson = JSON.parse(persistedPlan.stdout);
    assert.equal(persistedPlanJson.assignments[0].pool, "cli-pool-2");
    assert.equal(persistedPlanJson.cursor.generation, 1);
    assert.equal(persistedPlanJson.cursor.persistedLastPool, "cli-pool");
    assert.equal(await readFile(cursorPath, "utf8"), JSON.stringify(claimJson.cursor, null, 2) + "\n");

    const unknownOutcome = await execFileAsync(process.execPath, [
      CLI, "quota", "outcome", "dispatch-cli-001",
      "--pool", "cli-pool",
      "--outcome", "unknown",
      "--state-dir", stateDir,
      "--json",
    ], { env });
    assert.equal(JSON.parse(unknownOutcome.stdout).currentOutcome, "unknown");

    const confirmedOutcome = await execFileAsync(process.execPath, [
      CLI, "quota", "outcome", "dispatch-cli-001",
      "--pool", "cli-pool",
      "--outcome", "confirmed",
      "--state-dir", stateDir,
      "--json",
    ], { env });
    assert.equal(JSON.parse(confirmedOutcome.stdout).currentOutcome, "confirmed");

    // A delayed duplicate retry returns the prior claim without advancing generation.
    const duplicate = await execFileAsync(process.execPath, [
      CLI, "quota", "claim", "dispatch-cli-001",
      "--pool", "cli-pool",
      "--expected-generation", "0",
      "--policy-file", policyFile,
      "--observation-file", observationFile,
      "--state-dir", stateDir,
      "--billing-allowed",
      "--executor-available",
      "--json",
    ], { env });
    assert.equal(JSON.parse(duplicate.stdout).idempotent, true);
    assert.equal(JSON.parse(duplicate.stdout).cursor.generation, 1);

    const finalRecovery = await execFileAsync(process.execPath, [
      CLI, "quota", "recover", "--state-dir", stateDir, "--json",
    ], { env });
    const finalState = JSON.parse(finalRecovery.stdout);
    assert.equal(finalState.cursor.generation, 1);
    assert.equal(finalState.dispatchOutcomes["dispatch-cli-001"], "confirmed");
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});


test("quota status returns exit code 1 for blocked resource gates in text and JSON modes", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-quota-status-gate-"));
  const preloadFile = join(tempHome, "force-low-memory.mjs");
  const env = {
    ...process.env,
    HOME: tempHome,
    USERPROFILE: tempHome,
  };
  try {
    await writeFile(preloadFile, [
      'import os from "node:os";',
      "os.freemem = () => 512 * 1024 * 1024;",
      "os.loadavg = () => [0, 0, 0];",
      "",
    ].join("\n"), "utf8");

    env.NODE_OPTIONS = [
      process.env.NODE_OPTIONS,
      `--import=${pathToFileURL(preloadFile).href}`,
    ].filter(Boolean).join(" ");

    for (const args of [
      [CLI, "quota", "status"],
      [CLI, "quota", "status", "--json"],
    ]) {
      await assert.rejects(
        () => execFileAsync(process.execPath, args, { env }),
        (error) => {
          assert.equal(error.code, 1);
          if (args.includes("--json")) {
            const output = JSON.parse(error.stdout);
            assert.equal(output.gate.allowed, false);
            assert.equal(output.gate.reason, "resource_gate_low_memory");
          } else {
            assert.match(error.stdout, /DEFERRED \(resource_gate_low_memory\)/);
          }
          return true;
        }
      );
    }
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});
