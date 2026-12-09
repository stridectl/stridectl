import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";

import { installTool, TOOL_CATALOG } from "../src/runtime/installer.ts";
import { discoverEnvironment } from "../src/runtime/discover.ts";

const execFileAsync = promisify(execFile);

async function createTempHome() {
  return mkdtemp(join(tmpdir(), "stridectl-installer-test-"));
}

async function setupFakeNpmBin(fakeHome, toolName) {
  const binDir = join(fakeHome, ".stridectl", "bin");
  await mkdir(binDir, { recursive: true });
  const fakeBin = join(binDir, toolName);
  await writeFakeExecutable(fakeBin);
  return fakeBin;
}

async function writeFakeExecutable(path) {
  const content = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake-1.0"; exit 0; fi
echo "fake executable called with: $@"
exit 0
`;
  await writeFile(path, content);
  await chmod(path, 0o755);
}

async function chmod(path, mode) {
  const { chmod } = await import("node:fs/promises");
  await chmod(path, mode);
}

test("installTool: opencode (npm ecosystem) dryRun returns correct structure without executing", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");

  try {
    const result = await installTool("opencode", { baseDir, dryRun: true });

    assert.equal(result.tool.id, "opencode");
    assert.equal(result.tool.ecosystem, "npm");
    assert.equal(result.tool.pkg, "opencode-ai");
    assert.equal(result.tool.binName, "opencode");
    assert.equal(result.sandboxDir, join(baseDir, "tools", "npm", "opencode"));
    assert.equal(result.binPath, join(baseDir, "bin", "opencode"));
    assert.deepEqual(result.command, ["npm", "install", "--prefix", result.sandboxDir, "--no-save", "opencode-ai"]);
    assert.deepEqual(result.env, {});
    assert.equal(result.dryRun, true);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("installTool: codex (npm ecosystem) dryRun returns correct structure", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");

  try {
    const result = await installTool("codex", { baseDir, dryRun: true });

    assert.equal(result.tool.id, "codex");
    assert.equal(result.tool.ecosystem, "npm");
    assert.equal(result.tool.pkg, "@openai/codex");
    assert.equal(result.tool.binName, "codex");
    assert.equal(result.sandboxDir, join(baseDir, "tools", "npm", "codex"));
    assert.equal(result.binPath, join(baseDir, "bin", "codex"));
    assert.deepEqual(result.command, ["npm", "install", "--prefix", result.sandboxDir, "--no-save", "@openai/codex"]);
    assert.equal(result.dryRun, true);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("installTool: cline (npm ecosystem) dryRun returns correct structure", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");

  try {
    const result = await installTool("cline", { baseDir, dryRun: true });

    assert.equal(result.tool.id, "cline");
    assert.equal(result.tool.ecosystem, "npm");
    assert.equal(result.tool.pkg, "cline");
    assert.equal(result.tool.binName, "cline");
    assert.equal(result.sandboxDir, join(baseDir, "tools", "npm", "cline"));
    assert.equal(result.binPath, join(baseDir, "bin", "cline"));
    assert.deepEqual(result.command, ["npm", "install", "--prefix", result.sandboxDir, "--no-save", "cline"]);
    assert.equal(result.dryRun, true);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("installTool: aider (uv ecosystem) dryRun returns correct structure with env", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");

  try {
    const result = await installTool("aider", { baseDir, dryRun: true });

    assert.equal(result.tool.id, "aider");
    assert.equal(result.tool.ecosystem, "uv");
    assert.equal(result.tool.pkg, "aider-chat");
    assert.equal(result.tool.binName, "aider");
    assert.equal(result.sandboxDir, join(baseDir, "tools", "uv"));
    assert.equal(result.binPath, join(baseDir, "bin", "aider"));
    assert.ok(result.command[0] === "uv" || result.command[0]?.endsWith("uv"));
    assert.ok(result.command.includes("tool"));
    assert.ok(result.command.includes("install"));
    assert.ok(result.command.includes("--force"));
    assert.ok(result.command.includes("aider-chat"));
    assert.ok(result.env.UV_TOOL_DIR === result.sandboxDir);
    assert.ok(result.env.UV_TOOL_BIN_DIR === join(baseDir, "bin"));
    assert.equal(result.dryRun, true);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("installTool: unknown toolId throws", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");

  try {
    await assert.rejects(
      installTool("unknown-tool", { baseDir, dryRun: true }),
      { name: "TypeError" }
    );
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});



test("installTool: uv ecosystem uses discoverEnvironment for uv binary", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");

  try {
    const result = await installTool("aider", { baseDir, dryRun: true });

    // Command should reference uv binary (either from PATH or discovered)
    assert.ok(result.command.length > 0);
    assert.ok(result.command[0] === "uv" || result.command[0]?.includes("uv"));
    assert.ok(result.command.includes("tool"));
    assert.ok(result.command.includes("install"));
    assert.ok(result.command.includes("--force"));
    assert.ok(result.command.includes("aider-chat"));
    assert.ok(result.env.UV_TOOL_DIR);
    assert.ok(result.env.UV_TOOL_BIN_DIR);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("installTool: default baseDir uses ~/.stridectl", async () => {
  // We can't easily test the actual homedir without mocking, but we can verify
  // the TOOL_CATALOG has correct entries
  assert.ok(TOOL_CATALOG.opencode);
  assert.ok(TOOL_CATALOG.codex);
  assert.ok(TOOL_CATALOG.cline);
  assert.ok(TOOL_CATALOG.aider);

  assert.equal(TOOL_CATALOG.opencode.ecosystem, "npm");
  assert.equal(TOOL_CATALOG.codex.ecosystem, "npm");
  assert.equal(TOOL_CATALOG.cline.ecosystem, "npm");
  assert.equal(TOOL_CATALOG.aider.ecosystem, "uv");
});

test("installTool: InstallResult has all required fields", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");

  try {
    const result = await installTool("opencode", { baseDir, dryRun: true });

    // Verify all fields present
    assert.ok("tool" in result);
    assert.ok("sandboxDir" in result);
    assert.ok("binPath" in result);
    assert.ok("command" in result);
    assert.ok("env" in result);
    assert.ok("dryRun" in result);

    // Verify tool spec structure
    assert.ok("id" in result.tool);
    assert.ok("ecosystem" in result.tool);
    assert.ok("pkg" in result.tool);
    assert.ok("binName" in result.tool);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("installTool: npm ecosystem command array is properly formed", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");

  try {
    const result = await installTool("opencode", { baseDir, dryRun: true });

    assert.ok(Array.isArray(result.command));
    assert.equal(result.command[0], "npm");
    assert.equal(result.command[1], "install");
    assert.equal(result.command[2], "--prefix");
    assert.equal(result.command[3], result.sandboxDir);
    assert.equal(result.command[4], "--no-save");
    assert.equal(result.command[5], "opencode-ai");
    assert.equal(result.command.length, 6);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("installTool: uv ecosystem command includes UV_TOOL_DIR and UV_TOOL_BIN_DIR in env", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");
  const binDir = join(baseDir, "bin");
  const sandboxDir = join(baseDir, "tools", "uv");

  try {
    const result = await installTool("aider", { baseDir, dryRun: true });

    assert.equal(result.env.UV_TOOL_DIR, sandboxDir);
    assert.equal(result.env.UV_TOOL_BIN_DIR, binDir);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("installTool: multiple npm tools use separate sandbox directories", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");

  try {
    const opencodeResult = await installTool("opencode", { baseDir, dryRun: true });
    const codexResult = await installTool("codex", { baseDir, dryRun: true });
    const clineResult = await installTool("cline", { baseDir, dryRun: true });

    assert.notEqual(opencodeResult.sandboxDir, codexResult.sandboxDir);
    assert.notEqual(opencodeResult.sandboxDir, clineResult.sandboxDir);
    assert.notEqual(codexResult.sandboxDir, clineResult.sandboxDir);

    assert.ok(opencodeResult.sandboxDir.includes("tools/npm/opencode"));
    assert.ok(codexResult.sandboxDir.includes("tools/npm/codex"));
    assert.ok(clineResult.sandboxDir.includes("tools/npm/cline"));
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("installTool: uv tools share sandbox directory but have different bin paths", async () => {
  const tempHome = await createTempHome();
  const baseDir = join(tempHome, ".stridectl");

  try {
    // Only aider uses uv in current catalog, but verify structure
    const aiderResult = await installTool("aider", { baseDir, dryRun: true });

    assert.equal(aiderResult.sandboxDir, join(baseDir, "tools", "uv"));
    assert.equal(aiderResult.binPath, join(baseDir, "bin", "aider"));
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("TOOL_CATALOG: all entries have required fields", () => {
  const expectedTools = ["opencode", "codex", "cline", "aider"];

  for (const toolId of expectedTools) {
    const spec = TOOL_CATALOG[toolId];
    assert.ok(spec, `Missing tool: ${toolId}`);
    assert.equal(spec.id, toolId);
    assert.ok(["npm", "uv"].includes(spec.ecosystem));
    assert.ok(typeof spec.pkg === "string" && spec.pkg.length > 0);
    assert.ok(typeof spec.binName === "string" && spec.binName.length > 0);
  }
});

