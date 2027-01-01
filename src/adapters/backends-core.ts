/**
 * Pure backend-adapter algebra (STRIDECTL-BACKEND-SPECS-CORE-001).
 *
 * The static backend specification table and JSONL event normalization. Zero
 * host I/O: the adapter owns discovery, probes, processes and the clock.
 */
import { join } from "node:path";
import {
  type AIEvent,
  type AIRequest,
  type BackendId,
  type HeadlessCapability,
} from "./contract.js";

export interface BackendSpec {
  id: BackendId;
  binary: string;
  headlessCapabilities: HeadlessCapability[];
  envIndicators: string[];
  configIndicators: (home: string) => Array<{ label: string; path: string }>;
  profileConfigPaths: (home: string, workspaceName: string) => string[];
  buildExecArgs: (request: AIRequest) => string[];
}

export const BACKEND_SPECS: Record<BackendId, BackendSpec> = {
  opencode: {
    id: "opencode",
    binary: "opencode",
    headlessCapabilities: ["structured_sdk", "headless_cli", "json_stream"],
    envIndicators: [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
      "GROQ_API_KEY",
    ],
    configIndicators: (home) => [
      {
        label: "~/.local/share/opencode/auth.json",
        path: join(home, ".local", "share", "opencode", "auth.json"),
      },
      {
        label: "~/.config/opencode/opencode.json",
        path: join(home, ".config", "opencode", "opencode.json"),
      },
    ],
    profileConfigPaths: (home, ws) => [
      join(home, ".stridectl", "profiles", ws, "opencode.json"),
    ],
    buildExecArgs: (req) => [
      "run",
      // --standalone is mandatory: without it `opencode run` attaches to a
      // background/Desktop service instead of an isolated headless process.
      "--standalone",
      "--format",
      "json",
      ...(req.model ? ["--model", req.model] : []),
      ...(req.extraArgs ?? []),
      req.prompt,
    ],
  },
  "openrouter-http": {
    id: "openrouter-http",
    binary: "",
    headlessCapabilities: ["json_stream"],
    envIndicators: ["OPENROUTER_API_KEY"],
    configIndicators: () => [],
    profileConfigPaths: () => [],
    buildExecArgs: () => [],
  },
  codex: {
    id: "codex",
    binary: "codex",
    headlessCapabilities: ["headless_cli", "json_stream"],
    envIndicators: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    configIndicators: (home) => [
      { label: "~/.codex/auth.json", path: join(home, ".codex", "auth.json") },
      {
        label: "~/.codex/config.toml",
        path: join(home, ".codex", "config.toml"),
      },
    ],
    profileConfigPaths: (home, ws) => [
      join(home, ".stridectl", "profiles", ws, "codex", "config.toml"),
    ],
    buildExecArgs: (req) => [
      "exec",
      "--json",
      ...(req.model ? ["--model", req.model] : []),
      ...(req.extraArgs ?? []),
      req.prompt,
    ],
  },
  goose: {
    id: "goose",
    binary: "goose",
    headlessCapabilities: ["headless_cli"],
    envIndicators: [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GOOGLE_API_KEY",
      "OPENROUTER_API_KEY",
      "GOOSE_PROVIDER",
    ],
    configIndicators: (home) => [
      {
        label: "~/.config/goose/config.yaml",
        path: join(home, ".config", "goose", "config.yaml"),
      },
    ],
    profileConfigPaths: (home, ws) => [
      join(home, ".stridectl", "profiles", ws, "goose", "config.yaml"),
    ],
    buildExecArgs: (req) => [
      "run",
      "--text",
      req.prompt,
      ...(req.extraArgs ?? []),
    ],
  },
};

/** Normalize a single stdout line (JSONL or plain text) into a Co-CLI AIEvent. */



export function normalizeBackendLineCore(
  backendId: BackendId,
  line: string,
  { nowIso }: { nowIso: () => string }
): AIEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const timestamp = nowIso();

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const rawType = String(parsed.type ?? "").toLowerCase();
      if (rawType === "telemetry" || rawType === "usage" || parsed.tokens || parsed.costUsd !== undefined) {
        return { type: "telemetry", payload: { backendId, ...parsed }, timestamp };
      }
      if (rawType === "tool" || rawType === "tool_use" || rawType === "tool_call") {
        return { type: "tool", payload: { backendId, ...parsed }, timestamp };
      }
      if (rawType === "error") {
        return { type: "error", payload: { backendId, ...parsed }, timestamp };
      }
      if (rawType === "done" || rawType === "complete") {
        return { type: "done", payload: { backendId, ...parsed }, timestamp };
      }
      return {
        type: "text",
        payload: {
          backendId,
          text: String(parsed.text ?? parsed.content ?? parsed.message ?? trimmed),
          raw: parsed,
        },
        timestamp,
      };
    } catch {
      // Fall through to plain text event
    }
  }

  return {
    type: "text",
    payload: { backendId, text: trimmed },
    timestamp,
  };
}
