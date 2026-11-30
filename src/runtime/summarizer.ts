import { createHash } from 'node:crypto';

export interface SummaryTurn {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  at?: string;
}

export interface SummarizerOptions {
  maxHighlights?: number;
  maxHighlightChars?: number;
  priorSummarySha256?: string | null;
  nowIso?: string;
}

export interface StructuredSessionSummary {
  schemaVersion: 'stridectl-summary/v1';
  generatedAt: string;
  turnCount: number;
  preBytes: number;
  postBytes: number;
  reused: boolean;
  taskIds: string[];
  filePaths: string[];
  decisions: string[];
  blockers: string[];
  recentHighlights: string[];
  markdown: string;
  summarySha256: string;
}

const SECRET_RE = /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g;
const TASK_ID_RE = /\b(?:STRIDECTL|SWARM|CIR|CASE)-[A-Z0-9-]+\b|#\d{3,4}\b/g;
const FILE_PATH_RE = /(?:\/[A-Za-z0-9._-]+){2,}/g;

function redactSecrets(text: string): string {
  return text.replace(SECRET_RE, '[REDACTED]');
}

function uniqueSorted(items: Iterable<string>): string[] {
  return Array.from(new Set(items)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function summarizeSession(
  turns: SummaryTurn[],
  options: SummarizerOptions = {},
): StructuredSessionSummary {
  const maxHighlights = options.maxHighlights ?? 5;
  const maxHighlightChars = options.maxHighlightChars ?? 160;
  if (!Number.isInteger(maxHighlights) || maxHighlights <= 0) {
    throw new RangeError(`maxHighlights must be a positive integer, got ${maxHighlights}`);
  }
  if (!Number.isInteger(maxHighlightChars) || maxHighlightChars < 20) {
    throw new RangeError(`maxHighlightChars must be >= 20, got ${maxHighlightChars}`);
  }

  const generatedAt = options.nowIso ?? new Date(0).toISOString();
  const taskIds = new Set<string>();
  const filePaths = new Set<string>();
  const decisions: string[] = [];
  const blockers: string[] = [];
  let preBytes = 0;

  const cleanedTurns = turns.map((t) => {
    const raw = String(t?.content ?? '');
    preBytes += Buffer.byteLength(raw, 'utf8');
    const safe = redactSecrets(raw).replace(/\s+/g, ' ').trim();
    for (const m of safe.matchAll(TASK_ID_RE)) taskIds.add(m[0]);
    for (const m of safe.matchAll(FILE_PATH_RE)) filePaths.add(m[0]);
    if (/\b(ACCEPTED|DECISION|APPROVED|COMMITTED)\b/i.test(safe)) {
      decisions.push(safe.slice(0, maxHighlightChars));
    }
    if (/\b(BLOCKED|FAIL|ERROR|PARKED)\b/i.test(safe)) {
      blockers.push(safe.slice(0, maxHighlightChars));
    }
    return { role: t.role, text: safe };
  });

  const recentHighlights = cleanedTurns
    .slice(-maxHighlights)
    .map((t) => `[${t.role}] ${t.text.slice(0, maxHighlightChars)}`);

  const sortedTasks = uniqueSorted(taskIds);
  const sortedPaths = uniqueSorted(filePaths);
  const sortedDecisions = uniqueSorted(decisions);
  const sortedBlockers = uniqueSorted(blockers);

  const lines = [
    `## Session Summary (${turns.length} turns)`,
    `- **Tasks:** ${sortedTasks.length ? sortedTasks.join(', ') : 'none'}`,
    `- **Files:** ${sortedPaths.length ? sortedPaths.join(', ') : 'none'}`,
    `- **Decisions:** ${sortedDecisions.length ? sortedDecisions.join(' | ') : 'none'}`,
    `- **Blockers:** ${sortedBlockers.length ? sortedBlockers.join(' | ') : 'none'}`,
    '### Recent Highlights',
    ...recentHighlights.map((h) => `- ${h}`),
  ];
  const markdown = `${lines.join('\n')}\n`;
  const postBytes = Buffer.byteLength(markdown, 'utf8');
  const summarySha256 = createHash('sha256').update(markdown, 'utf8').digest('hex');
  const reused = Boolean(options.priorSummarySha256 && options.priorSummarySha256 === summarySha256);

  return {
    schemaVersion: 'stridectl-summary/v1',
    generatedAt,
    turnCount: turns.length,
    preBytes,
    postBytes,
    reused,
    taskIds: sortedTasks,
    filePaths: sortedPaths,
    decisions: sortedDecisions,
    blockers: sortedBlockers,
    recentHighlights,
    markdown,
    summarySha256,
  };
}
