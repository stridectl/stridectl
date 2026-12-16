import React, { useEffect, useState } from "react";
import { Command } from "commander";
import { resolve as resolvePath } from "node:path";
import { readFile } from "node:fs/promises";
import { Box, Text, render } from "ink";
import { ConfirmInput, PasswordInput } from "@inkjs/ui";
import { createOpencodeClient } from "@opencode-ai/sdk";
import { compileAllProfiles } from "./adapters/opencode.js";
import { runBackendDoctor } from "./adapters/backends.js";
import { verifyAllAdapters } from "./adapters/verify.js";
import { planQuotaFanout, type PoolPolicy } from "./runtime/quota-scheduler.js";
import {
  claimQuotaDispatch,
  recordQuotaDispatchOutcome,
  recoverQuotaSchedulerCursor,
  inspectQuotaSchedulerCursor,
  QuotaJournalError,
} from "./runtime/quota-journal.js";
import type { BackendDoctorEntry } from "./adapters/contract.js";
import { discoverEnvironment, type DiscoveryReport } from "./runtime/discover.js";
import {
  getSessionRecord,
  listSessionRecords,
  pruneSessions,
  recoverOrphanedSessions,
} from "./runtime/sessions.js";
import { TOOL_CATALOG, installTool, type ToolSpec } from "./runtime/installer.js";
import {
  launchEngineProcess,
  prepareEngineSpawn,
  type EngineId,
  type EngineSpawnPlan,
} from "./runtime/spawner.js";
import {
  DEFAULT_API_BASE_URL,
  clearAuthSession,
  loadAuthSession,
  pollDeviceToken,
  requestDeviceCode,
  saveAuthSession,
} from "./team/auth.js";
import {
  VALID_PROVIDERS,
  listProviderKeys,
  removeProviderKey,
  resolveProviderEnv,
  setProviderKey,
  type ProviderId,
} from "./team/keys.js";
import { syncOrgProfile } from "./team/sync.js";
import { SessionView } from "./tui/SessionView.js";

function DoctorView({
  report,
  backends,
}: {
  report: DiscoveryReport;
  backends: BackendDoctorEntry[];
}) {
  return (
    <Box flexDirection="column" padding={1} borderStyle="round" borderColor="cyan">
      <Text bold color="cyan">stridectl doctor (offline)</Text>
      <Text>OS: {report.os.platform} ({report.os.arch})</Text>
      <Box marginTop={1} flexDirection="column">
        <Text bold>Runtime Managers:</Text>
        {Object.entries(report.managers).map(([name, loc]) => (
          <Text key={name}>  • {name}: {loc ?? "not found"}</Text>
        ))}
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text bold>AI CLIs (Co-CLI Backends — delegated native auth):</Text>
        {backends.map((b) => (
          <Text key={b.id}>
            {"  • "}
            {b.id}: {b.info.installed ? `${b.info.binaryPath} (${b.info.version ?? "version unknown"}, ${b.info.source})` : "not installed"}
            {" | auth: "}
            {b.auth.state} ({b.auth.method}, delegated)
            {" | headless: "}
            {b.info.headlessCapabilities.join(",")}
          </Text>
        ))}
      </Box>
    </Box>
  );
}

const VALID_ENGINES: EngineId[] = ["opencode", "codex", "goose"];

function LauncherView({
  attachUrl,
  attachPassword,
  spawnRequested,
  engine = "opencode",
  profile,
  autoConfirm,
  dryRun,
}: {
  attachUrl?: string;
  attachPassword?: string;
  spawnRequested?: boolean;
  engine?: EngineId;
  profile?: string;
  autoConfirm?: boolean;
  dryRun?: boolean;
}) {
  const [status, setStatus] = useState("Initializing...");
  const [attachedUrl, setAttachedUrl] = useState<string | null>(null);
  const [plan, setPlan] = useState<EngineSpawnPlan | null>(null);
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);

  const executeSpawn = (resolvedPlan: EngineSpawnPlan) => {
    const envSummary = Object.entries(resolvedPlan.env)
      .filter(
        ([k]) =>
          k !== "PATH" &&
          k !== "OPENCODE_SERVER_PASSWORD" &&
          !k.endsWith("_API_KEY")
      )
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    const injectedKeyNames = Object.keys(resolvedPlan.env).filter((k) =>
      k.endsWith("_API_KEY")
    );
    const keySuffix = injectedKeyNames.length
      ? ` [keys: ${injectedKeyNames.join(", ")}]`
      : "";

    if (dryRun) {
      setStatus(
        `[dry-run] Would spawn [${resolvedPlan.engine}] ${resolvedPlan.binary} ${resolvedPlan.args.join(" ")} (${envSummary})${keySuffix}`
      );
      return;
    }
    const child = launchEngineProcess(resolvedPlan);
    setStatus(
      `Spawned isolated ${resolvedPlan.engine} (PID ${child.pid}) using profile "${profile ?? "default"}"${keySuffix}`
    );
  };

  useEffect(() => {
    if (attachUrl) {
      const client = createOpencodeClient({
        baseUrl: attachUrl,
        ...(attachPassword
          ? {
              headers: {
                Authorization: `Basic ${Buffer.from(`opencode:${attachPassword}`).toString("base64")}`,
              },
            }
          : {}),
      });
      client.config
        .get()
        .then(() => setAttachedUrl(attachUrl))
        .catch((err: Error) => setStatus(`Attach failed: ${err.message}`));
      return;
    }

    // Hard rule: never auto-spawn unless --spawn is explicitly passed
    if (spawnRequested) {
      resolveProviderEnv()
        .then((extraEnv) => prepareEngineSpawn({ engine, profile, extraEnv }))
        .then((p) => {
          setPlan(p);
          if (autoConfirm || dryRun) {
            executeSpawn(p);
          } else {
            setAwaitingConfirm(true);
            setStatus(`Confirmation required before spawning ${p.engine}:`);
          }
        })
        .catch((err: Error) => setStatus(`Spawn aborted: ${err.message}`));
      return;
    }

    discoverEnvironment().then((rep) => {
      const found = Object.entries(rep.tools)
        .filter(([, p]) => Boolean(p))
        .map(([k]) => k);
      setStatus(
        found.length
          ? `Ready (detected: ${found.join(", ")}). Use --url <endpoint> to attach or --spawn --engine <opencode|codex|goose>.`
          : "No AI CLIs detected. Run `stridectl doctor` for environment details."
      );
    });
  }, [attachUrl, attachPassword, spawnRequested, engine, profile, autoConfirm, dryRun]);

  if (attachedUrl) {
    return <SessionView baseUrl={attachedUrl} password={attachPassword} profile={profile} />;
  }

  return (
    <Box flexDirection="column" padding={1} borderStyle="round" borderColor="cyan">
      <Text bold color="green">@stridectl/cli</Text>
      <Text>{status}</Text>
      {awaitingConfirm && plan && (
        <Box flexDirection="column" marginTop={1}>
          <Text>Binary: {plan.binary}</Text>
          <Text>Profile: {plan.profileDir}</Text>
          <Box marginTop={1}>
            <Text color="yellow">Start isolated {plan.engine} process? (y/N) </Text>
            <ConfirmInput
              defaultChoice="cancel"
              onConfirm={() => {
                setAwaitingConfirm(false);
                executeSpawn(plan);
              }}
              onCancel={() => {
                setAwaitingConfirm(false);
                setStatus("Spawn cancelled by user.");
              }}
            />
          </Box>
        </Box>
      )}
    </Box>
  );
}

const program = new Command()
  .name("stridectl")
  .description("Multi-runtime AI CLI wrapper & team control plane")
  .version("0.4.1");

program
  .command("doctor")
  .description("Run offline OS, runtime manager, and Co-CLI backend adapter discovery")
  .option("--json", "Output raw JSON")
  .action(async (opts: { json?: boolean }) => {
    const [report, backends] = await Promise.all([
      discoverEnvironment(),
      runBackendDoctor(),
    ]);
    if (opts.json) {
      console.log(JSON.stringify({ ...report, backends }, null, 2));
      return;
    }
    render(<DoctorView report={report} backends={backends} />);
  });

program
  .command("login")
  .description("Authenticate with a Stridectl team control plane via OAuth device flow")
  .option("--api-url <url>", "Control plane API base URL", DEFAULT_API_BASE_URL)
  .option("--dry-run", "Show auth endpoint and store path without network calls")
  .option("--json", "Output machine-readable JSON")
  .action(async (opts: { apiUrl: string; dryRun?: boolean; json?: boolean }) => {
    try {
      if (opts.dryRun) {
        const existing = await loadAuthSession();
        const payload = {
          dryRun: true,
          apiUrl: opts.apiUrl,
          deviceEndpoint: `${opts.apiUrl.replace(/\/+$/, "")}/oauth/device/code`,
          authenticated: Boolean(existing?.accessToken),
        };
        console.log(JSON.stringify(payload, null, 2));
        return;
      }

      const code = await requestDeviceCode({ apiBaseUrl: opts.apiUrl });
      console.log(`Open ${code.verification_uri} and enter code: ${code.user_code}`);
      const session = await pollDeviceToken({
        apiBaseUrl: opts.apiUrl,
        deviceCode: code.device_code,
        intervalSec: code.interval,
      });
      const storePath = await saveAuthSession(session);
      if (opts.json) {
        console.log(JSON.stringify({ authenticated: true, apiUrl: session.apiBaseUrl, storePath }, null, 2));
        return;
      }
      console.log(`Authenticated with ${session.apiBaseUrl} (saved to ${storePath})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Login failed: ${msg}`);
      process.exitCode = 1;
    }
  });

program
  .command("logout")
  .description("Remove stored Stridectl team credentials from ~/.stridectl/auth.json")
  .action(async () => {
    const removed = await clearAuthSession();
    console.log(removed ? "Logged out (removed ~/.stridectl/auth.json)." : "No stored session found.");
  });

program
  .command("sync")
  .description("Compile workspace.yaml (or remote --org policy) into isolated OpenCode, Codex, and Goose profiles")
  .option("-f, --file <path>", "Path to canonical workspace.yaml", "workspace.yaml")
  .option("--org <slug>", "Pull remote workspace.yaml policy for an organization")
  .option("--api-url <url>", "Override control plane API base URL for --org")
  .option("--dry-run", "Preview remote --org sync plan without network calls")
  .option("--json", "Output machine-readable JSON")
  .action(
    async (opts: {
      file: string;
      org?: string;
      apiUrl?: string;
      dryRun?: boolean;
      json?: boolean;
    }) => {
      try {
        if (opts.org) {
          const res = await syncOrgProfile({
            org: opts.org,
            apiBaseUrl: opts.apiUrl,
            dryRun: opts.dryRun,
          });
          if (opts.json || "dryRun" in res) {
            console.log(JSON.stringify(res, null, 2));
            return;
          }
          render(
            <Box flexDirection="column" padding={1} borderStyle="round" borderColor="green">
              <Text bold color="green">stridectl sync --org {opts.org} complete</Text>
              <Text>Source: {res.source}</Text>
              <Text>Profile Dir: {res.profileDir}</Text>
              <Text>Generated: opencode.json, codex/config.toml, goose/config.yaml</Text>
            </Box>
          );
          return;
        }

        const res = await compileAllProfiles(opts.file);
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        render(
          <Box flexDirection="column" padding={1} borderStyle="round" borderColor="green">
            <Text bold color="green">stridectl sync complete</Text>
            <Text>Workspace: {res.workspaceName}</Text>
            <Text>Profile Dir: {res.profileDir}</Text>
            <Text>Generated: opencode.json, codex/config.toml, goose/config.yaml</Text>
          </Box>
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Sync failed: ${msg}`);
        process.exitCode = 1;
      }
    }
  );

program
  .command("install <tool>")
  .description(`Install optional helper tools into ~/.stridectl/bin (${Object.keys(TOOL_CATALOG).join(", ")}); native backend CLIs are user-managed`)
  .option("--dry-run", "Print isolated install plan without downloading packages")
  .option("--json", "Output machine-readable JSON")
  .action(async (tool: string, opts: { dryRun?: boolean; json?: boolean }) => {
    if (tool === "opencode") {
      console.error("native_cli_installation_not_managed:opencode; install OpenCode independently and let StrideCtl discover it");
      process.exitCode = 1;
      return;
    }
    if (!Object.hasOwn(TOOL_CATALOG, tool)) {
      console.error(`Unknown tool "${tool}". Available: ${Object.keys(TOOL_CATALOG).join(", ")}`);
      process.exitCode = 1;
      return;
    }

    try {
      const res = await installTool(tool as ToolSpec["id"], { dryRun: opts.dryRun });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      render(
        <Box flexDirection="column" padding={1} borderStyle="round" borderColor="yellow">
          <Text bold color="yellow">
            stridectl install {res.tool.id} {res.dryRun ? "(dry-run)" : ""}
          </Text>
          <Text>Ecosystem: {res.tool.ecosystem} ({res.tool.pkg})</Text>
          <Text>Sandbox: {res.sandboxDir}</Text>
          <Text>Shim: {res.binPath}</Text>
          <Text>Command: {res.command.join(" ")}</Text>
        </Box>
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Install failed: ${msg}`);
      process.exitCode = 1;
    }
  });

program
  .command("run", { isDefault: true })
  .description("Launch interactive TUI (attaches to --url by default; never auto-spawns)")
  .option("--url <url>", "Attach to an existing headless OpenCode server URL")
  .option("--password <token>", "Optional Basic auth password for --url (defaults to OPENCODE_SERVER_PASSWORD)")
  .option("--spawn", "Explicitly opt in to spawning an isolated engine process")
  .option("-e, --engine <engine>", "Target engine (opencode, codex, goose)", "opencode")
  .option("-p, --profile <name>", "Isolated profile name under ~/.stridectl/profiles", "default")
  .option("-y, --yes", "Skip interactive confirmation prompt when --spawn is passed")
  .option("--dry-run", "Print isolated spawn plan without starting any process")
  .action(
    (opts: {
      url?: string;
      password?: string;
      spawn?: boolean;
      engine?: string;
      profile?: string;
      yes?: boolean;
      dryRun?: boolean;
    }) => {
      if (opts.engine && !VALID_ENGINES.includes(opts.engine as EngineId)) {
        console.error(`Invalid engine "${opts.engine}". Must be one of: ${VALID_ENGINES.join(", ")}`);
        process.exitCode = 1;
        return;
      }
      render(
        <LauncherView
          attachUrl={opts.url}
          attachPassword={opts.password ?? process.env.OPENCODE_SERVER_PASSWORD}
          spawnRequested={opts.spawn}
          engine={(opts.engine as EngineId) ?? "opencode"}
          profile={opts.profile}
          autoConfirm={opts.yes}
          dryRun={opts.dryRun}
        />
      );
    }
  );

function KeyPromptView({ provider }: { provider: ProviderId }) {
  const [done, setDone] = useState<string | null>(null);

  return (
    <Box flexDirection="column" padding={1} borderStyle="round" borderColor="cyan">
      <Text bold color="cyan">Set BYOK API key for {provider}</Text>
      {done ? (
        <Text color="green">{done}</Text>
      ) : (
        <Box marginTop={1}>
          <Text>Enter API key: </Text>
          <PasswordInput
            placeholder="sk-..."
            onSubmit={(val) => {
              setProviderKey(provider, val)
                .then(() => setDone(`Saved ${provider} key to ~/.stridectl/keys.json (0600).`))
                .catch((err: Error) => setDone(`Error: ${err.message}`));
            }}
          />
        </Box>
      )}
    </Box>
  );
}

const keysCmd = program
  .command("keys")
  .description("Manage local BYOK provider API keys (~/.stridectl/keys.json, 0600)");

keysCmd
  .command("set <provider>")
  .description(`Store a BYOK API key (${VALID_PROVIDERS.join(", ")})`)
  .option("--key <apiKey>", "Provide key non-interactively (prefer interactive prompt when possible)")
  .action(async (provider: string, opts: { key?: string }) => {
    if (!VALID_PROVIDERS.includes(provider as ProviderId)) {
      console.error(`Invalid provider "${provider}". Available: ${VALID_PROVIDERS.join(", ")}`);
      process.exitCode = 1;
      return;
    }
    const p = provider as ProviderId;
    if (opts.key) {
      try {
        await setProviderKey(p, opts.key);
        console.log(`Saved ${p} key to ~/.stridectl/keys.json (0600).`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
      return;
    }
    render(<KeyPromptView provider={p} />);
  });

keysCmd
  .command("list")
  .description("List configured BYOK providers (masked)")
  .option("--json", "Output machine-readable JSON")
  .action(async (opts: { json?: boolean }) => {
    const items = await listProviderKeys();
    if (opts.json) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    render(
      <Box flexDirection="column" padding={1} borderStyle="round" borderColor="cyan">
        <Text bold color="cyan">BYOK Provider Keys</Text>
        {items.map((item) => (
          <Text key={item.provider}>
            {"  "}• {item.provider} ({item.envVar}):{" "}
            {item.configured ? `${item.masked} [${item.source}]` : "not set"}
          </Text>
        ))}
      </Box>
    );
  });

keysCmd
  .command("rm <provider>")
  .description("Remove a stored BYOK provider key")
  .action(async (provider: string) => {
    if (!VALID_PROVIDERS.includes(provider as ProviderId)) {
      console.error(`Invalid provider "${provider}". Available: ${VALID_PROVIDERS.join(", ")}`);
      process.exitCode = 1;
      return;
    }
    const removed = await removeProviderKey(provider as ProviderId);
    console.log(removed ? `Removed ${provider} key.` : `No stored key found for ${provider}.`);
  });

const sessionCmd = program
  .command("session")
  .description("Inspect unified Co-CLI sessions stored under ~/.stridectl/sessions");

sessionCmd
  .command("list")
  .description("List recorded Co-CLI sessions")
  .option("--json", "Output machine-readable JSON")
  .action(async (opts: { json?: boolean }) => {
    const records = await listSessionRecords();
    if (opts.json) {
      console.log(JSON.stringify(records, null, 2));
      return;
    }
    if (records.length === 0) {
      console.log("No sessions recorded.");
      return;
    }
    for (const r of records) {
      console.log(
        `${r.sessionId}  [${r.backendId}]  ${r.status}  events=${r.eventCount}  tokens=${r.telemetry.inputTokens}in/${r.telemetry.outputTokens}out  ($${r.telemetry.costUsd.toFixed(4)})`
      );
    }
  });

sessionCmd
  .command("inspect <id>")
  .description("Inspect a single Co-CLI session by ID")
  .option("--json", "Output machine-readable JSON")
  .action(async (id: string) => {
    const record = await getSessionRecord(id);
    if (!record) {
      console.error(`Session "${id}" not found.`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(record, null, 2));
  });

sessionCmd
  .command("recover")
  .description("Mark orphaned running sessions (dead PID) as interrupted")
  .option("--json", "Output machine-readable JSON")
  .action(async (opts: { json?: boolean }) => {
    const recovered = await recoverOrphanedSessions();
    if (opts.json) {
      console.log(JSON.stringify({ recoveredCount: recovered.length, recovered }, null, 2));
      return;
    }
    console.log(
      recovered.length === 0
        ? "No orphaned sessions found."
        : `Recovered ${recovered.length} orphaned session(s): ${recovered.map((r) => r.sessionId).join(", ")}`
    );
  });

sessionCmd
  .command("prune")
  .description("Archive completed sessions older than a retention period (dry-run by default)")
  .option("--older-than <duration>", "Retention threshold (e.g. 30d, 12h, 15m, 45s)", "30d")
  .option("--dry-run", "Report qualifying sessions without modifying files (default)")
  .option("--apply", "Archive qualifying sessions into ~/.stridectl/sessions/.pruned/")
  .option("--json", "Output machine-readable JSON")
  .action(async (opts: { olderThan?: string; dryRun?: boolean; apply?: boolean; json?: boolean }) => {
    if (opts.dryRun && opts.apply) {
      console.error("Error: --dry-run and --apply cannot be combined.");
      process.exitCode = 1;
      return;
    }
    const dryRun = !opts.apply;
    try {
      const result = await pruneSessions({
        olderThan: opts.olderThan ?? "30d",
        dryRun,
      });
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.dryRun) {
        console.log(
          result.candidates.length === 0
            ? `[dry-run] No completed sessions older than ${result.olderThan} to archive.`
            : `[dry-run] Would archive ${result.candidates.length} session(s) older than ${result.olderThan}: ${result.candidates.join(", ")}`
        );
      } else {
        console.log(
          `Archived ${result.archived.length} session(s) older than ${result.olderThan} (skipped=${result.skipped.length}, recoveredTmp=${result.recoveredTmp.length}, errors=${result.errors.length}).`
        );
      }
      if (result.errors.length > 0) {
        process.exitCode = 1;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Error: ${msg}`);
      process.exitCode = 1;
    }
  });

program
  .command("telemetry")
  .description("Aggregate token usage, cost, and session health across Co-CLI sessions")
  .option("--json", "Output machine-readable JSON")
  .action(async (opts: { json?: boolean }) => {
    const records = await listSessionRecords();
    const byStatus: Record<string, number> = {};
    const byBackend: Record<string, number> = {};
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;

    for (const r of records) {
      byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
      byBackend[r.backendId] = (byBackend[r.backendId] ?? 0) + 1;
      totalInputTokens += r.telemetry.inputTokens;
      totalOutputTokens += r.telemetry.outputTokens;
      totalCostUsd += r.telemetry.costUsd;
    }

    const summary = {
      sessionCount: records.length,
      byStatus,
      byBackend,
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
    };

    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    console.log(
      `Sessions: ${summary.sessionCount} | Tokens: ${summary.totalInputTokens}in/${summary.totalOutputTokens}out | Cost: $${summary.totalCostUsd.toFixed(4)}`
    );
  });

program
  .command("verify")
  .description("Verify AIBackendAdapter conformance across OpenCode, Codex, and Goose (offline)")
  .option("--json", "Output machine-readable JSON")
  .option("--home <path>", "Use an alternate HOME for isolated, non-invasive verification")
  .option("--exercise", "Explicitly launch installed backend CLIs for an execution/stream/terminate smoke test; runs in a disposable temporary working directory; may consume provider quota or incur cost")
  .action(async (opts: { json?: boolean; home?: string; exercise?: boolean }) => {
    try {
      const report = await verifyAllAdapters({
        ...(opts.home ? { homeDir: resolvePath(opts.home) } : {}),
        exerciseExecution: Boolean(opts.exercise),
      });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`stridectl verify: ${report.overallStatus.toUpperCase()}`);
        for (const b of Object.values(report.backends)) {
          console.log(
            `  • ${b.id}: status=${b.status} contract=${b.contractOk ? "PASS" : "FAIL"} discovery=${b.checks.discovery.status} auth=${b.checks.authentication.status} prepare=${b.checks.prepare.status} execution=${b.executionCycle.status}`
          );
          for (const reason of b.skippedReasons) console.log(`      skipped: ${reason}`);
        }
        console.log(`  • error classification: ${report.errorClassification.status}`);
      }
      if (report.overallStatus === "failed") process.exitCode = 1;
      else if (report.overallStatus === "partial") process.exitCode = 2;
    } catch {
      console.error("stridectl verify failed: verification_options_invalid_or_operation_failed");
      process.exitCode = 1;
    }
  });

async function readQuotaJsonRecord(filePath: string, label: string): Promise<Record<string, unknown>> {
  const resolvedPath = resolvePath(filePath);
  const parsed: unknown = JSON.parse(await readFile(resolvedPath, "utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    (Object.getPrototypeOf(parsed) !== Object.prototype && Object.getPrototypeOf(parsed) !== null)
  ) {
    throw new Error(`${label} must contain a JSON object keyed by pool ID`);
  }
  return parsed as Record<string, unknown>;
}

async function readQuotaRegistry(filePath: string): Promise<readonly PoolPolicy[]> {
  const resolvedPath = resolvePath(filePath);
  const parsed: unknown = JSON.parse(await readFile(resolvedPath, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new Error("registry file must contain a JSON array of pool policies");
  }
  return parsed as readonly PoolPolicy[];
}

interface QuotaPlanFileOptions {
  registryFile?: string;
  policyFile?: string;
  observationFile?: string;
  cooldownFile?: string;
}

async function loadQuotaPlanFiles(opts: QuotaPlanFileOptions) {
  if ((opts.observationFile || opts.cooldownFile) && !opts.policyFile) {
    throw new Error("--observation-file and --cooldown-file require --policy-file");
  }
  return {
    ...(opts.registryFile ? { policies: await readQuotaRegistry(opts.registryFile) } : {}),
    ...(opts.policyFile ? { quotaPolicies: await readQuotaJsonRecord(opts.policyFile, "policy file") } : {}),
    ...(opts.observationFile ? { quotaObservations: await readQuotaJsonRecord(opts.observationFile, "observation file") } : {}),
    ...(opts.cooldownFile ? { cooldownStates: await readQuotaJsonRecord(opts.cooldownFile, "cooldown file") as Record<string, string | null> } : {}),
  };
}

function reportQuotaCommandError(error: unknown, operation: string): void {
  if (error instanceof QuotaJournalError) {
    console.error(JSON.stringify({
      operation,
      error: { code: error.code, message: error.message, details: error.details },
    }, null, 2));
  } else {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ operation, error: { code: "operation_failed", message } }, null, 2));
  }
  process.exitCode = 1;
}

const quotaCmd = program
  .command("quota")
  .description("Read-only quota planning plus explicit local claim-journal operations");

quotaCmd
  .command("status")
  .description("Show pool eligibility decisions and host resource gate status (read-only)")
  .option("--registry-file <path>", "Optional pool registry JSON array")
  .option("--policy-file <path>", "Strict v1 per-pool policy JSON object")
  .option("--observation-file <path>", "Strict v1 quota observations JSON object")
  .option("--cooldown-file <path>", "Preloaded cooldown deadlines JSON object")
  .option("--json", "Output machine-readable JSON")
  .option("--allow-billing-guarded", "Include pools explicitly flagged billingGuard: true")
  .action(async (opts: QuotaPlanFileOptions & { json?: boolean; allowBillingGuarded?: boolean }) => {
    try {
      const fileOptions = await loadQuotaPlanFiles(opts);
      const plan = planQuotaFanout([], {
        ...fileOptions,
        billingGuard: { enabled: true, allowGuardedPools: Boolean(opts.allowBillingGuarded) },
      });
      if (opts.json) {
        console.log(JSON.stringify({
          gate: plan.gate,
          decisions: plan.decisions,
          configurationErrors: plan.configurationErrors ?? [],
          escalation: plan.escalation,
        }, null, 2));
      } else {
        console.log(`Resource gate: ${plan.gate.allowed ? "ALLOWED" : `DEFERRED (${plan.gate.reason})`}`);
        for (const d of plan.decisions) {
          console.log(`  • ${d.pool} (${d.executor}): ${d.admitted ? d.verdict : `excluded:${d.verdict}`}`);
        }
        if (plan.configurationErrors?.length) {
          for (const error of plan.configurationErrors) console.error(`  ! ${error}`);
        }
      }
      // Text and JSON modes share the same machine-readable failure semantics.
      if (!plan.gate.allowed || (plan.configurationErrors?.length ?? 0) > 0) {
        process.exitCode = 1;
      }
    } catch (error) {
      reportQuotaCommandError(error, "quota_status");
    }
  });

quotaCmd
  .command("plan")
  .description("Compute a deterministic read-only quota fan-out plan (never advances the persistent cursor)")
  .option("--workloads <count>", "Number of read-only workloads to plan", "1")
  .option("--allow-mutating", "Allow mutating workloads")
  .option("--allow-billing-guarded", "Include pools explicitly flagged billingGuard: true")
  .option("--last-pool <pool>", "Manual planning override; starts rotation after this pool")
  .option("--registry-file <path>", "Optional pool registry JSON array")
  .option("--policy-file <path>", "Strict v1 per-pool policy JSON object")
  .option("--observation-file <path>", "Strict v1 quota observations JSON object")
  .option("--cooldown-file <path>", "Preloaded cooldown deadlines JSON object")
  .option("--state-dir <path>", "Read the persistent cursor from this scheduler state directory (read-only)")
  .option("--json", "Output machine-readable JSON")
  .action(async (opts: {
    workloads: string;
    allowMutating?: boolean;
    allowBillingGuarded?: boolean;
    lastPool?: string;
    stateDir?: string;
    json?: boolean;
  } & QuotaPlanFileOptions) => {
    try {
      const cursorInspection = await inspectQuotaSchedulerCursor({
        ...(opts.stateDir ? { stateDir: resolvePath(opts.stateDir) } : {}),
      });
      const selectedLastPool = opts.lastPool ?? cursorInspection.cursor.last_pool;
      const countValue = Number(opts.workloads);
      if (!Number.isSafeInteger(countValue) || countValue < 0) {
        throw new Error("--workloads must be a non-negative safe integer");
      }
      const count = countValue;
      const workloads = Array.from({ length: count }, (_, i) => ({
        id: `workload-${i + 1}`,
        readOnly: !opts.allowMutating,
      }));
      const fileOptions = await loadQuotaPlanFiles(opts);
      const plan = planQuotaFanout(workloads, {
        ...fileOptions,
        allowMutating: Boolean(opts.allowMutating),
        billingGuard: { enabled: true, allowGuardedPools: Boolean(opts.allowBillingGuarded) },
        lastPool: selectedLastPool,
      });
      if (opts.json) {
        console.log(JSON.stringify({
          ...plan,
          cursor: {
            generation: cursorInspection.cursor.generation,
            persistedLastPool: cursorInspection.cursor.last_pool,
            selectedLastPool,
            manualOverride: opts.lastPool ?? null,
            recoveryRequired: cursorInspection.recoveryRequired,
          },
        }, null, 2));
      } else {
        console.log(`Planned ${plan.assignments.length}/${count} workloads (deferred=${plan.deferred.length}, escalation=${plan.escalation})`);
        console.log(`Cursor generation=${cursorInspection.cursor.generation} lastPool=${cursorInspection.cursor.last_pool ?? "none"} manualOverride=${opts.lastPool ?? "none"}`);
        for (const a of plan.assignments) {
          console.log(`  • ${a.workloadId} -> ${a.pool} (${a.executor}, ${a.verdict})`);
        }
        for (const error of plan.configurationErrors ?? []) console.error(`  ! ${error}`);
      }
      if (!plan.gate.allowed || plan.configurationErrors?.length) process.exitCode = 1;
    } catch (error) {
      reportQuotaCommandError(error, "quota_plan");
    }
  });

quotaCmd
  .command("cursor")
  .description("Inspect the authoritative quota cursor without creating or repairing state")
  .option("--state-dir <path>", "Scheduler state directory")
  .option("--json", "Output machine-readable JSON")
  .action(async (opts: { stateDir?: string; json?: boolean }) => {
    try {
      const result = await inspectQuotaSchedulerCursor({
        ...(opts.stateDir ? { stateDir: resolvePath(opts.stateDir) } : {}),
      });
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else console.log(`Cursor generation=${result.cursor.generation} lastPool=${result.cursor.last_pool ?? "none"} recoveryRequired=${result.recoveryRequired}`);
    } catch (error) {
      reportQuotaCommandError(error, "quota_cursor");
    }
  });

quotaCmd
  .command("recover")
  .description("Recover the cursor snapshot from the authoritative journal (writes local state)")
  .option("--state-dir <path>", "Explicit scheduler state directory")
  .option("--json", "Output machine-readable JSON")
  .action(async (opts: { stateDir?: string; json?: boolean }) => {
    try {
      const result = await recoverQuotaSchedulerCursor({
        ...(opts.stateDir ? { stateDir: resolvePath(opts.stateDir) } : {}),
      });
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else console.log(`Cursor generation=${result.cursor.generation} lastPool=${result.cursor.last_pool ?? "none"} recovered=${result.recovered}`);
    } catch (error) {
      reportQuotaCommandError(error, "quota_recover");
    }
  });

quotaCmd
  .command("claim <dispatch-id>")
  .description("Commit an eligible local scheduler claim; does not execute a backend/provider")
  .requiredOption("--pool <pool>", "Pool selected for this dispatch")
  .requiredOption("--expected-generation <generation>", "Cursor generation observed by the planner")
  .requiredOption("--policy-file <path>", "Strict v1 policy map JSON")
  .option("--observation-file <path>", "Strict v1 observation map JSON (required for finite pools)")
  .option("--cooldown-file <path>", "Preloaded cooldown deadlines JSON object")
  .option("--state-dir <path>", "Scheduler state directory")
  .requiredOption("--billing-allowed", "Explicitly confirm the caller's billing safety gate passed")
  .requiredOption("--executor-available", "Explicitly confirm the pool executor is available")
  .option("--json", "Output machine-readable JSON")
  .action(async (dispatchId: string, opts: {
    pool: string;
    expectedGeneration: string;
    policyFile: string;
    observationFile?: string;
    cooldownFile?: string;
    stateDir?: string;
    billingAllowed?: boolean;
    executorAvailable?: boolean;
    json?: boolean;
  }) => {
    try {
      const policyMap = await readQuotaJsonRecord(opts.policyFile, "policy file");
      const observationMap = opts.observationFile
        ? await readQuotaJsonRecord(opts.observationFile, "observation file")
        : {};
      const cooldownMap = opts.cooldownFile
        ? await readQuotaJsonRecord(opts.cooldownFile, "cooldown file")
        : {};
      if ((opts.billingAllowed !== true) || (opts.executorAvailable !== true)) {
        throw new Error("Both --billing-allowed and --executor-available are required");
      }
      if (!/^(0|[1-9][0-9]*)$/.test(opts.expectedGeneration)) {
        throw new Error("--expected-generation must be a non-negative integer");
      }
      const expectedGeneration = Number(opts.expectedGeneration);
      const nowMs = Date.now();
      const result = await claimQuotaDispatch({
        dispatchId,
        poolId: opts.pool,
        expectedGeneration,
        ...(opts.stateDir ? { stateDir: resolvePath(opts.stateDir) } : {}),
        quotaPolicy: Object.prototype.hasOwnProperty.call(policyMap, opts.pool)
          ? policyMap[opts.pool]
          : null,
        quotaObservation: Object.prototype.hasOwnProperty.call(observationMap, opts.pool)
          ? observationMap[opts.pool]
          : null,
        eligibilityContext: {
          nowMs,
          billingAllowed: true,
          executorAvailable: true,
          cooldownUntil: Object.prototype.hasOwnProperty.call(cooldownMap, opts.pool)
            ? cooldownMap[opts.pool] as string | null
            : null,
        },
      });
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else console.log(`Claim ${result.idempotent ? "already committed" : "committed"}: dispatch=${dispatchId} pool=${opts.pool} generation=${result.cursor.generation}`);
    } catch (error) {
      reportQuotaCommandError(error, "quota_claim");
    }
  });

quotaCmd
  .command("outcome <dispatch-id>")
  .description("Record executor confirmation, failure, or unknown result; does not advance the cursor")
  .requiredOption("--pool <pool>", "Pool associated with the committed claim")
  .requiredOption("--outcome <status>", "confirmed, failed, or unknown")
  .option("--state-dir <path>", "Scheduler state directory")
  .option("--json", "Output machine-readable JSON")
  .action(async (dispatchId: string, opts: {
    pool: string;
    outcome: string;
    stateDir?: string;
    json?: boolean;
  }) => {
    try {
      const result = await recordQuotaDispatchOutcome({
        dispatchId,
        poolId: opts.pool,
        outcome: opts.outcome as "confirmed" | "failed" | "unknown",
        ...(opts.stateDir ? { stateDir: resolvePath(opts.stateDir) } : {}),
      });
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else console.log(`Dispatch outcome ${result.idempotent ? "already recorded" : "recorded"}: ${dispatchId}=${result.currentOutcome}`);
    } catch (error) {
      reportQuotaCommandError(error, "quota_outcome");
    }
  });

program.parse();
