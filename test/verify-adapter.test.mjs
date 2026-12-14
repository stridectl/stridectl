import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CLI = join(process.cwd(), "dist", "index.js");

async function runVerifierSource(source) {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", source],
    { cwd: process.cwd(), env: process.env }
  );
  return JSON.parse(stdout);
}

const adapterFixtureSource = `
  import { verifyAllAdapters } from "./src/adapters/verify.ts";
  const ids = ["opencode", "codex", "goose"];
  const calls = Object.fromEntries(ids.map((id) => [id, { execute: 0, stream: 0, terminate: 0 }]));
  const secretSentinel = "sk-verifier-secret-must-not-appear";
  const makeAdapter = (id, overrides = {}) => ({
    id,
    async discover() {
      return overrides.discovery ?? { id, installed: true, binaryPath: "/fake/" + id, source: "path", version: "fixture-1", headlessCapabilities: ["headless_cli"], injectedSecret: secretSentinel };
    },
    async checkAuthentication() {
      return overrides.auth ?? { state: "configured", delegated: true, method: "native_env", indicators: ["OPENAI_API_KEY"], injectedSecret: secretSentinel };
    },
    async prepare(workspace) {
      return overrides.prepare ?? { id, configPaths: [workspace.rootDir + "/.stridectl/profiles/" + workspace.name + "/" + id + "/config.json"], injectedSecret: secretSentinel };
    },
    async execute() { calls[id].execute += 1; return { executionId: id + "-fixture", backendId: id }; },
    async *stream() { calls[id].stream += 1; yield { type: "text", payload: { text: "fixture" }, timestamp: new Date().toISOString() }; yield { type: "done", payload: { exitCode: 0 }, timestamp: new Date().toISOString() }; },
    async terminate() { calls[id].terminate += 1; },
    ...overrides.methods,
  });
  const factory = (id) => makeAdapter(id, overridesById[id] ?? {});
  const overridesById = globalThis.__overridesById ?? {};
  const homeDir = "/tmp/stridectl-verifier-fixture-home";
  const result = await verifyAllAdapters({
    homeDir,
    env: { ...process.env, OPENAI_API_KEY: secretSentinel },
    adapterFactory: factory,
    exerciseExecution: Boolean(globalThis.__exercise),
  });
  console.log(JSON.stringify({ result, calls, secretSentinel }));
`;

test("M03 offline verifier: all installed fixture adapters pass without executing a backend", async () => {
  const payload = await runVerifierSource(adapterFixtureSource);
  const { result, calls } = payload;
  assert.equal(result.overallStatus, "passed");
  assert.equal(result.overallPass, true);
  assert.equal(result.errorClassification.status, "passed");
  assert.deepEqual(Object.keys(result.backends), ["opencode", "codex", "goose"]);
  for (const backend of Object.values(result.backends)) {
    assert.equal(backend.status, "passed");
    assert.equal(backend.contractOk, true);
    assert.deepEqual(backend.checks, {
      contract: { status: "passed" },
      discovery: { status: "passed" },
      authentication: { status: "passed" },
      prepare: { status: "passed" },
    });
    assert.equal(backend.executionCycle.status, "skipped");
  }
  for (const call of Object.values(calls)) {
    assert.deepEqual(call, { execute: 0, stream: 0, terminate: 0 });
  }
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(payload.secretSentinel));
  assert.ok(serialized.includes("OPENAI_API_KEY"));
});

test("M03 reports absent backends as partial, not a false overall pass", async () => {
  const payload = await runVerifierSource(`
    import { verifyAllAdapters } from "./src/adapters/verify.ts";
    const ids = ["opencode", "codex", "goose"];
    const factory = (id) => ({
      id,
      async discover() { return { id, installed: id !== "goose", binaryPath: id === "goose" ? null : "/fake/" + id, source: id === "goose" ? "none" : "path", version: null, headlessCapabilities: ["headless_cli"] }; },
      async checkAuthentication() { return { state: "unconfigured", delegated: true, method: "none", indicators: [] }; },
      async prepare(w) { return { id, configPaths: [w.rootDir + "/.stridectl/profiles/" + w.name + "/" + id + "/config"] }; },
      async execute() {}, async *stream() {}, async terminate() {},
    });
    const result = await verifyAllAdapters({ homeDir: "/tmp/verify-home", adapterFactory: factory });
    console.log(JSON.stringify(result));
  `);
  assert.equal(payload.overallStatus, "partial");
  assert.equal(payload.overallPass, false);
  assert.equal(payload.backends.goose.status, "partial");
  assert.equal(payload.backends.goose.discovery.installed, false);
  assert.deepEqual(payload.backends.goose.skippedReasons, ["backend_not_installed"]);
  assert.equal(payload.backends.opencode.status, "passed");
});

test("M03 separates structural contract status from auth/prepare violations and filters unsafe paths", async () => {
  const payload = await runVerifierSource(`
    import { verifyAllAdapters } from "./src/adapters/verify.ts";
    const factory = (id) => ({
      id,
      async discover() { return { id, installed: true, binaryPath: "/fake/" + id, source: "path", version: "sk-secret-leak-version", headlessCapabilities: ["headless_cli"], injectedSecret: "sk-secret-leak" }; },
      async checkAuthentication() { return { state: "configured", delegated: false, method: "native_env", indicators: ["sk-secret-leak", "OPENAI_API_KEY"], injectedSecret: "sk-secret-leak" }; },
      async prepare(w) { return { id, configPaths: [w.rootDir + "/outside-secret.json"], injectedSecret: "sk-secret-leak" }; },
      async execute() {}, async *stream() {},
      // terminate is intentionally missing from the runtime contract fixture.
    });
    const result = await verifyAllAdapters({ homeDir: "/tmp/verify-home", adapterFactory: factory });
    console.log(JSON.stringify(result));
  `);
  const backend = payload.backends.opencode;
  assert.equal(payload.overallStatus, "failed");
  assert.equal(backend.contractOk, false);
  assert.equal(backend.checks.contract.status, "failed");
  assert.ok(backend.violations.some((v) => v.reason === "missing_method:terminate"));
  assert.ok(backend.violations.some((v) => v.reason === "auth_must_be_delegated"));
  assert.ok(backend.violations.some((v) => v.reason === "prepare_config_path_outside_workspace_profile"));
  assert.deepEqual(backend.auth.indicators, ["OPENAI_API_KEY"]);
  assert.deepEqual(backend.prepare.configPaths, []);
  assert.ok(!JSON.stringify(payload).includes("sk-secret-leak"));
});

test("M03 explicit execution exercise calls execute, stream, and terminate only when opted in", async () => {
  const payload = await runVerifierSource(`
    globalThis.__exercise = true;
    import { verifyAllAdapters } from "./src/adapters/verify.ts";
    const calls = { execute: 0, stream: 0, terminate: 0 };
    const factory = (id) => ({
      id,
      async discover() { return { id, installed: true, binaryPath: "/fake/" + id, source: "path", version: "fixture", headlessCapabilities: ["headless_cli"] }; },
      async checkAuthentication() { return { state: "unconfigured", delegated: true, method: "none", indicators: [] }; },
      async prepare(w) { return { id, configPaths: [w.rootDir + "/.stridectl/profiles/" + w.name + "/" + id + "/config"] }; },
      async execute() { calls.execute += 1; return { executionId: id + "-test", backendId: id }; },
      async *stream() { calls.stream += 1; yield { type: "done", payload: { exitCode: 0 }, timestamp: new Date().toISOString() }; },
      async terminate() { calls.terminate += 1; },
    });
    const result = await verifyAllAdapters({ homeDir: "/tmp/verify-home", adapterFactory: factory, exerciseExecution: true });
    console.log(JSON.stringify({ result, calls }));
  `);
  assert.equal(payload.result.overallStatus, "passed");
  for (const backend of Object.values(payload.result.backends)) {
    assert.equal(backend.executionCycle.status, "passed");
    assert.equal(backend.executionCycle.sawDone, true);
    assert.equal(backend.executionCycle.terminated, true);
  }
  assert.deepEqual(payload.calls, { execute: 3, stream: 3, terminate: 3 });
});

test("M03 CLI --home and --exercise use fake backend executables and never expose env secret values", { skip: process.platform === "win32" }, async () => {
  const home = await mkdtemp(join(tmpdir(), "stridectl-verify-cli-"));
  const binDir = join(home, ".stridectl", "bin");
  const userOpenCodeBinDir = join(home, ".opencode", "bin");
  const secret = "sk-m03-cli-secret-sentinel";
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${userOpenCodeBinDir}:${process.env.PATH || ""}`,
    OPENAI_API_KEY: secret,
  };
  try {
    await mkdir(binDir, { recursive: true });
    await mkdir(userOpenCodeBinDir, { recursive: true });
    // Place a stale sandbox opencode binary to assert the native CLI ownership guard ignores it.
    const staleSandboxOpenCode = join(binDir, "opencode");
    await writeFile(staleSandboxOpenCode, '#!/bin/sh\necho "stale-sandbox-opencode" >&2\nexit 99\n', "utf8");
    await chmod(staleSandboxOpenCode, 0o755);
    for (const binary of ["opencode", "codex", "goose"]) {
      const fixture = binary === "opencode" ? join(userOpenCodeBinDir, binary) : join(binDir, binary);
      await writeFile(
        fixture,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo fixture-1.0; exit 0; fi\nprintf \'{"type":"text","text":"fixture output"}\\n\'\nprintf \'{"type":"done","exitCode":0}\\n\'\nexit 0\n',
        "utf8"
      );
      await chmod(fixture, 0o755);
    }

    const out = await execFileAsync(process.execPath, [CLI, "verify", "--home", home, "--exercise", "--json"], { env });
    const report = JSON.parse(out.stdout);
    assert.equal(report.overallStatus, "passed");
    assert.equal(report.overallPass, true);
    assert.equal(report.backends.opencode.discovery.binaryPath, join(userOpenCodeBinDir, "opencode"));
    assert.notEqual(report.backends.opencode.discovery.source, "sandbox");
    assert.ok(!out.stdout.includes(secret));
    for (const backend of Object.values(report.backends)) {
      assert.equal(backend.discovery.installed, true);
      assert.equal(backend.executionCycle.status, "passed");
      assert.equal(backend.executionCycle.sawDone, true);
      assert.equal(backend.executionCycle.terminated, true);
      assert.ok(backend.prepare.configPaths.every((p) => p.startsWith(join(home, ".stridectl", "profiles"))));
    }

    const help = await execFileAsync(process.execPath, [CLI, "verify", "--help"], { env });
    assert.match(help.stdout, /--home <path>/);
    assert.match(help.stdout, /--exercise/);
    assert.match(help.stdout, /may consume provider\s+quota or\s+incur cost/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});


test("M03-R1 uses exact auth indicator allowlisting and redacts opaque environment secrets from all report fields", async () => {
  const secret = "UPPERCASE_NON_TOKEN_SECRET_SENTINEL";
  const payload = await runVerifierSource(
    `import { verifyAllAdapters } from "./src/adapters/verify.ts";
     const secret = ${JSON.stringify(secret)};
     const factory = (id) => ({
       id,
       async discover() { return { id, installed: true, binaryPath: "/fake/" + id + "/" + secret + "/binary", source: "path", version: "release-" + secret + "-candidate", headlessCapabilities: ["headless_cli"] }; },
       async checkAuthentication() { return { state: "configured", delegated: true, method: "native_env", indicators: ["UNTRUSTED_SECRET_INDICATOR", "OPENAI_API_KEY"] }; },
       async prepare(w) { return { id, configPaths: [w.rootDir + "/.stridectl/profiles/" + w.name + "/" + id + "/config-" + secret + ".json"] }; },
       async execute() {}, async *stream() {}, async terminate() {},
     });
     const result = await verifyAllAdapters({
       homeDir: "/tmp/m03-redaction-home",
       env: { ...process.env, CUSTOM_VENDOR_TOKEN: secret, OPENAI_API_KEY: "sk-another-private-sentinel" },
       adapterFactory: factory,
     });
     console.log(JSON.stringify({ result }));`
  );
  const backend = payload.result.backends.opencode;
  const serialized = JSON.stringify(payload.result);
  assert.equal(backend.discovery.version, "release-[redacted]-candidate");
  assert.deepEqual(backend.auth.indicators, ["OPENAI_API_KEY"]);
  assert.deepEqual(backend.prepare.configPaths, []);
  assert.ok(backend.violations.some((item) => item.reason === "auth_indicators_invalid_or_unsafe"));
  assert.ok(backend.violations.some((item) => item.reason === "discovery_binary_path_contains_sensitive_data"));
  assert.ok(backend.violations.some((item) => item.reason === "discovery_version_contains_sensitive_data"));
  assert.ok(backend.violations.some((item) => item.reason === "prepare_config_path_contains_sensitive_data"));
  assert.ok(!serialized.includes(secret));
  assert.ok(!serialized.includes("sk-another-private-sentinel"));
  assert.ok(!serialized.includes("UNTRUSTED_SECRET_INDICATOR"));
});

test("M03-R2 rejects profile paths that traverse a symlink outside the workspace profile", { skip: process.platform === "win32" }, async () => {
  const home = await mkdtemp(join(tmpdir(), "stridectl-m03-symlink-home-"));
  const outside = await mkdtemp(join(tmpdir(), "stridectl-m03-symlink-outside-"));
  const profileRoot = join(home, ".stridectl", "profiles", "verify-ws");
  const escapedPath = join(profileRoot, "external", "outside.json");
  try {
    await mkdir(profileRoot, { recursive: true });
    await symlink(outside, join(profileRoot, "external"), "dir");
    const payload = await runVerifierSource(
      `import { verifyAllAdapters } from "./src/adapters/verify.ts";
       const home = ${JSON.stringify(home)};
       const escapedPath = ${JSON.stringify(escapedPath)};
       const factory = (id) => ({
         id,
         async discover() { return { id, installed: true, binaryPath: "/fake/" + id, source: "path", version: "fixture", headlessCapabilities: ["headless_cli"] }; },
         async checkAuthentication() { return { state: "unconfigured", delegated: true, method: "none", indicators: [] }; },
         async prepare() { return { id, configPaths: [escapedPath] }; },
         async execute() {}, async *stream() {}, async terminate() {},
       });
       const result = await verifyAllAdapters({ homeDir: home, adapterFactory: factory });
       console.log(JSON.stringify({ result }));`
    );
    const backend = payload.result.backends.opencode;
    assert.equal(payload.result.overallStatus, "failed");
    assert.ok(backend.violations.some((item) => item.reason === "prepare_config_path_symlink_component"));
    assert.deepEqual(backend.prepare.configPaths, []);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("M03-R3 enforces an outer execute deadline and aborts a cooperative adapter", async () => {
  const payload = await runVerifierSource(
    `import { verifyExecutionCycle } from "./src/adapters/verify.ts";
     let abortObserved = false;
     let streamCalls = 0;
     let terminateCalls = 0;
     const adapter = {
       id: "opencode",
       async execute(request) {
         return await new Promise((_resolve, reject) => {
           request.signal.addEventListener("abort", () => {
             abortObserved = true;
             reject(new Error("adapter_cancelled"));
           }, { once: true });
         });
       },
       async *stream() { streamCalls += 1; },
       async terminate() { terminateCalls += 1; },
     };
     const startedAt = Date.now();
     const result = await verifyExecutionCycle(adapter, { timeoutMs: 250 });
     console.log(JSON.stringify({ result, abortObserved, streamCalls, terminateCalls, elapsedMs: Date.now() - startedAt }));`
  );
  assert.equal(payload.result.status, "failed");
  assert.equal(payload.result.reason, "execute_phase_timed_out");
  assert.ok(payload.result.violations.includes("execution_execute_timeout"));
  assert.equal(payload.abortObserved, true);
  assert.equal(payload.streamCalls, 0);
  assert.equal(payload.terminateCalls, 0);
  assert.ok(payload.elapsedMs < 1500, `execute deadline took ${payload.elapsedMs}ms`);
});

test("M03-R3 terminates an execution returned after the execute deadline", async () => {
  const payload = await runVerifierSource(
    `import { verifyExecutionCycle } from "./src/adapters/verify.ts";
     let abortObserved = false;
     let streamCalls = 0;
     const terminatedIds = [];
     const adapter = {
       id: "opencode",
       async execute(request) {
         return await new Promise((resolve) => {
           request.signal.addEventListener("abort", () => {
             abortObserved = true;
             setTimeout(() => resolve({ executionId: "late-execution", backendId: "opencode" }), 20);
           }, { once: true });
         });
       },
       async *stream() { streamCalls += 1; },
       async terminate(execution) { terminatedIds.push(execution.executionId); },
     };
     const result = await verifyExecutionCycle(adapter, { timeoutMs: 250 });
     await new Promise((resolve) => setTimeout(resolve, 75));
     console.log(JSON.stringify({ result, abortObserved, streamCalls, terminatedIds }));`
  );
  assert.equal(payload.result.status, "failed");
  assert.equal(payload.result.reason, "execute_phase_timed_out");
  assert.equal(payload.abortObserved, true);
  assert.equal(payload.streamCalls, 0);
  assert.deepEqual(payload.terminatedIds, ["late-execution"]);
});

test("M03-R3 native headless adapter kills its child when the execute signal is aborted", { skip: process.platform === "win32" }, async () => {
  const home = await mkdtemp(join(tmpdir(), "stridectl-m03-abort-home-"));
  const binDir = join(home, ".opencode", "bin");
  try {
    await mkdir(binDir, { recursive: true });
    const fixture = join(binDir, "opencode");
    await writeFile(
      fixture,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo fixture-1.0; exit 0; fi\nexec sleep 30\n',
      "utf8"
    );
    await chmod(fixture, 0o755);
    const payload = await runVerifierSource(
      `import { createBackendAdapter } from "./src/adapters/backends.ts";
       const home = ${JSON.stringify(home)};
       const adapter = createBackendAdapter("opencode", { homeDir: home, env: { ...process.env, HOME: home } });
       const controller = new AbortController();
       const execution = await adapter.execute({ prompt: "fixture", cwd: home, timeoutMs: 5000, signal: controller.signal });
       const eventsPromise = (async () => { const events = []; for await (const event of adapter.stream(execution)) events.push(event); return events; })();
       setTimeout(() => controller.abort(), 50);
       const events = await Promise.race([eventsPromise, new Promise((_, reject) => setTimeout(() => reject(new Error("abort_not_observed")), 2000))]);
       await adapter.terminate(execution);
       console.log(JSON.stringify({ events }));`
    );
    const done = payload.events.find((event) => event.type === "done");
    assert.ok(done, "native adapter should emit a terminal event after abort");
    assert.equal(done.payload.signal, "SIGTERM");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
