# EFFICIENCY-POLICY-001 (v1)

Cross-cutting efficiency policy for StrideCtl and the Swarm. It is a policy,
not an authority: it never grants execution rights, never overrides a stop
switch, and never changes a task's priority or authorization.

Board: #340. Influences QUOTA-SCHEDULER, SESSION-CONTEXT, PROMPT-CACHE,
SUMMARIZATION, SESSION-AUTOMATION and the CIR contracts (#345).

## 1. Scope and invariants

- Applies to every dispatched worker, relay hop, review and coordinator tick.
- Efficiency rules are **advisory defaults**; an explicit operator instruction
  or a safety rule (kill switch, review gate, protected write) always wins.
- No rule may drop evidence. Compaction, batching and caching must preserve the
  artifact of record (task capsule, ledger entry, test output) even when the
  transcript is discarded.
- Measure before tuning: a rule that cannot be checked from existing telemetry
  is a hypothesis, not a policy. Mark it `[hypothesis]`.

## 2. Context and packing

1. Pre-pack context with `swarm pack --query <terms> --max-chars 8000` before
   any provider call; keep the policy prefix stable and put the changing
   objective later.
2. A session budget is **<= 20 turns or 60 KB**, whichever is reached first.
   Past that, write a handoff card and start fresh (`/compact` for same topic,
   `/new` for a new task boundary).
3. Prefer pointers to artifacts (path + SHA) over pasted content.
4. One task per session. Mixing tasks defeats capsule reuse and cache hits.

## 3. Model and tier discipline

1. T0 script/deterministic work stays T0: routing, polling, registry reads,
   validation and tests that need no model.
2. **No automatic escalation.** A worker never promotes itself from T0 to T1 or
   from T1 to T2/T3. Escalation is a recorded decision by an authorized role
   (`escalate_agent`) with a reason.
3. Pin one model per stage. Switch models only at a clean capsule boundary
   (mid-session switching invalidates prompt caches and re-reads context).
4. Burn order: local llama.cpp -> free CLIs/OpenCode -> monthly Copilot ->
   weekly AGY -> remote GPU. Never cold-start remote GPU for one small prompt.

## 4. Slicing and parallelism

1. **1-4 files per slice.** A slice is one reviewable diff with one reason to
   exist. Larger changes are split, not reviewed as one blob.
2. Parallel `j1/j2`, serial `j3`: discovery and implementation may run in
   parallel when their allowlists are disjoint; integration, publication and
   any shared-state write are serial.
3. Predecessor slices run in strictly earlier windows; no two slices in one
   wave share a file (the `wave_plan` disjointness rule).
4. Never exceed the measured scale-gate budget. Headroom 0 means no new
   spawns, regardless of queue depth.

## 5. Failure handling

1. **Classify before retry:** transient (timeout, rate limit, lock contention),
   configuration (missing env, wrong path), defect (test failure, bad diff), or
   exhausted (quota/context cap). Only transient failures retry, with a bounded
   budget; configuration and defect failures return with evidence.
2. A retry never repeats the same prompt blindly: it carries the failure class
   and the previous evidence.
3. Exhausted quota is not a failure to retry; it parks the lane and lets the
   scheduler pick a different pool.

## 6. Testing and evidence

1. Local deterministic tests first ($0), then provider work. A worker that
   cannot reproduce a failure locally must say so.
2. Every slice reports: changed paths, test command and result, and the HEAD
   it was based on.
3. Evidence-preserving compaction: keep the test summary, the diffstat and the
   decision; drop the reasoning transcript.
4. Green tests alone do not prove reconciliation; obsolete paths and
   conflicting sources of truth must be checked too.

## 7. Verification (how each rule is checked)

| Rule | Evidence |
|---|---|
| pack <= 8000 chars | `swarm pack` output size in the dispatch log |
| <= 20 turns / 60 KB | session handoff card (`size_bytes`, turns) |
| no auto-escalation | registry `escalate_agent` only; audit tier in dispatch record |
| 1-4 files/slice | `git diff --stat` per slice |
| j1/j2 parallel, j3 serial | wave plan assignments and the serial integration lock |
| budget respected | scale-gate decision vs spawned pids |
| failure classified | dispatch record `status`/`reason` taxonomy |
| local tests first | test command in the worker report |

## 8. Non-goals

- No quota or billing decisions (QUOTA-SCHEDULER owns those).
- No priority or authorization changes (Case Registry and auth authority own
  those).
- No silent automation: applying a rule that mutates state still requires the
  normal permission flow.
