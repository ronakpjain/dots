# Swarm mode

Parallel-agent orchestration for Pi: split a goal into tasks, fan out to
isolated `pi` subagents (one git worktree each), verify, and merge back.

## Entry points

| What | How |
|---|---|
| Model-driven | `swarm` tool (`goal`, optional `tasks`, `maxWorkers`, `verify`, `review`, `dryRun`, …) |
| Interactive | `/swarm <goal>` — wizard prompts for worker model, planner model, worker count, verification, and review; live phase/elapsed/task status is shown above the editor while it runs |
| Inspect | `swarm_status` tool / `/swarm-status [runId]` |
| Retry merge | `swarm_merge` tool / `/swarm-merge <runId>` |
| Clean up | `swarm_cleanup` tool / `/swarm-cleanup <runId\|all>` |

## Model selection

- `workerModel`: model for worker subagents, as `provider/id`
  (e.g. `openai/gpt-6-luna`). Default: inherit the current session model.
  Cheap + fast models suit mechanical tasks; stronger models suit design-heavy ones.
- `plannerModel`: model for the decomposition call.
  Default: current session model. A strong planner with cheap workers is
  often the best cost/quality trade.
- Unknown models and missing API keys fail fast before anything spawns —
  never as N identical worker failures.
- The `/swarm` command asks for both models (plus worker count,
  verification, and review) through an interactive picker.

## How it works

```
goal → decompose (LLM planner → JSON task graph)
     → ownership check (flag overlapping files)
     → waves (topological sort; parallel within a wave)
     → worktree per task (swarm/<runId>/<task>, branched from HEAD)
     → worker per task (isolated `pi --mode json` process, briefing + budget)
     → verify per worktree (+ one fixer retry on failure)
     → merge in wave order (git apply --check first; conflicts kept, never clobbered)
     → optional read-only reviewer pass over the merged diff
```

## Context management (why the main thread stays lean)

- **Shared briefing packet**: goal + bounded repo map (`git ls-files`) + conventions
  (`AGENTS.md`/`CLAUDE.md`/`CONTRIBUTING.md`, truncated) built once per run.
- **Isolated contexts**: each worker is a separate `pi` process — zero shared
  attention with the main thread or siblings.
- **Compressed handoffs**: dependent tasks receive only digests (≤4 lines each)
  of completed dependencies, never transcripts.
- **Digests back**: the `swarm` tool returns per-task summaries + merge report.
  Full transcripts live in `.pi/swarm/<runId>/logs/` and are referenced by path.
- **Output contract**: workers must finish with `## Completed / ## Files Changed /
  ## Notes`, which is what the digest parser reads.

## Layout of a run (`.pi/swarm/<runId>/`)

- `state.json` — run status + per-task status (source of truth for resume/merge).
- `logs/<task>.log` / `logs/<task>-retry.log` — full JSONL transcripts + digest.
- `worktrees/<task>/` — task checkouts (kept on failure/conflict for resolution).

## Tips

- Workers are full `pi` sessions: your global extensions, tool gates, and
  memory hooks apply inside them too. If a gate blocks a worker's edit, the
  worker prompt tells it to satisfy the gate and retry, then prove the change
  with `git diff --stat` — never to claim blocked work as done.
- Give the planner a crisp goal with file hints; decomposition quality decides everything.
- Prefer `verify` (e.g. `npm test`, `go test ./...`) — the fixer retry only works with a signal.
- `dryRun` (tool param) first for big goals: check the wave plan and ownership overlaps.
- One worker at a time ("1 (sequential)" in the wizard) when tasks share murky boundaries and you value safety over speed.
- Merge conflicts are workspaces, not errors: open the kept worktree, resolve, `git add`,
  then `/swarm-cleanup <runId>`.

## Files

- `index.ts` — tools, commands, orchestration driver, rendering.
- `types.ts` — task/run types, wave scheduling, ownership analysis, ids.
- `state.ts` — run-dir layout + `state.json` persistence.
- `git.ts` — repo detection, repo map, conventions, worktree lifecycle, patching.
- `decompose.ts` — planner prompt + JSON extraction + dependency remapping.
- `briefing.ts` — shared briefing packet, per-task prompts, fixer suffix.
- `worker.ts` — isolated subprocess spawning, streaming, budgets, digests.
- `merge.ts` — verify + ordered merge with conflict capture.
