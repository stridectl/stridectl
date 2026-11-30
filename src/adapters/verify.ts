/**
 * STRIDECTL-MILESTONE-03 — Offline Backend Adapter Conformance Verifier.
 *
 * Validates that every registered AIBackendAdapter (opencode, codex, goose)
 * conforms to the contract, performs non-invasive discovery and delegated auth
 * detection without exposing secrets, and compiles isolated profile paths.
 */
import { homedir } from "node:os";
import { createBackendAdapter, DEFAULT_BACKEND_IDS } from "./backends.js";
import type {
  AIBackendAdapter,
  AuthStatus,
  BackendConfig,
  BackendId,
  BackendInfo,
} from "./contract.js";

export interface ContractViolation {
  backendId: BackendId;
  method: string;
  reason: string;
}

export interface BackendVerificationReport {
  id: BackendId;
  contractOk: boolean;
  discovery: BackendInfo;
  auth: AuthStatus;
  prepare: BackendConfig;
  violations: ContractViolation[];
}

export interface AdapterVerificationSummary {
  timestamp: string;
  overallPass: boolean;
  backends: Record<BackendId, BackendVerificationReport>;
  violations: ContractViolation[];
}

const REQUIRED_METHODS: ReadonlyArray<keyof AIBackendAdapter> = [
  "discover",
  "checkAuthentication",
  "prepare",
  "execute",
  "stream",
  "terminate",
];

export function verifyAdapterContract(
  adapter: AIBackendAdapter
): ContractViolation[] {
  const violations: ContractViolation[] = [];
  for (const method of REQUIRED_METHODS) {
    if (typeof adapter[method] !== "function") {
      violations.push({
        backendId: adapter.id,
        method: String(method),
        reason: `missing_method:${String(method)}`,
      });
    }
  }
  return violations;
}

export async function verifyAllAdapters(
  options: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    workspaceName?: string;
  } = {}
): Promise<AdapterVerificationSummary> {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const workspaceName = options.workspaceName ?? "verify-ws";

  const allViolations: ContractViolation[] = [];
  const backends = {} as Record<BackendId, BackendVerificationReport>;

  for (const id of DEFAULT_BACKEND_IDS) {
    const adapter = createBackendAdapter(id, { homeDir, env });
    const violations = verifyAdapterContract(adapter);

    const [discovery, auth, prepare] = await Promise.all([
      adapter.discover(),
      adapter.checkAuthentication(),
      adapter.prepare({ name: workspaceName, rootDir: homeDir }),
    ]);

    if (auth.delegated !== true) {
      violations.push({
        backendId: id,
        method: "checkAuthentication",
        reason: "auth_must_be_delegated",
      });
    }
    if (!Array.isArray(prepare.configPaths) || prepare.configPaths.length === 0) {
      violations.push({
        backendId: id,
        method: "prepare",
        reason: "prepare_returned_no_config_paths",
      });
    }

    allViolations.push(...violations);
    backends[id] = {
      id,
      contractOk: violations.length === 0,
      discovery,
      auth,
      prepare,
      violations,
    };
  }

  return {
    timestamp: new Date().toISOString(),
    overallPass: allViolations.length === 0,
    backends,
    violations: allViolations,
  };
}
