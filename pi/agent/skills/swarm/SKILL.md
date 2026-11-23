---
name: swarm
description: Fan out a goal to parallel subagents in isolated git worktrees, then verify and merge
---

# Swarm mode

Turn a multi-part goal into parallel agent work with real isolation, then merge it back.

## When to use it

Good fit: multi-file features, parallel refactors, test+implementation splits, docs+code, anything with 2+ independent pieces.
Bad fit: single-file tweaks, strictly sequential work, exploratory debugging. The orchestration overhead is not worth it there.

## How to run it

Fastest path — let the model drive:

```
/swarm [--workers N] [--model P/M] [--planner-model P/M] [--sequential] [--no-worktree] [--verify CMD] [--review] [--dry-run] <goal>
```

Model selection: `--model` sets the worker model, `--planner-model` the
decomposer (both `provider/id`, e.g. `openai/gpt-6-luna`). Defaults inherit the
session model. The `swarm` tool exposes the same as `workerModel` / `plannerModel`.

Or ask directly: "swarm on <goal>". The `swarm` tool decomposes the goal (LLM planner pass), schedules dependency waves, spawns one isolated `pi` worker per task in its own worktree, verifies, and merges.

## The machinery

- **Orchestrator**: `swarm` tool (or `/swarm` command) plans the task graph and drives every phase.
- **Decomposition**: planner model returns JSON `{tasks:[{title, detail, files, dependsOn, acceptance}]}`; falls back to a single task on bad output. `--dry-run` shows the plan without spawning.
- **Worktrees**: one `git worktree` + branch (`swarm/<runId>/<task>`) per task, branched from HEAD. Non-git repos fall back to shared-tree mode with file-ownership rules.
- **Context management**: shared briefing packet (goal, repo map, conventions) + compressed handoffs (completed-task digests only) + per-task output budgets. Full transcripts live in `.pi/swarm/<runId>/logs/`; the main context only ever sees digests.
- **Waves**: topological scheduling — tasks run in parallel within a wave, waves run in order. `--sequential` forces one worker at a time.
- **Ownership**: disjoint `files` per task; overlaps are flagged before spawning and conflicts are captured (not clobbered) at merge.
- **Verify + retry**: optional `--verify CMD` (e.g. `npm test`) runs per worktree; failures get exactly one fixer retry with the failure tail injected.
- **Merge**: diffs apply to the main checkout in wave order via `git apply --check` first. Conflicts keep their worktree for manual resolution.
- **Review**: `--review` spawns a read-only reviewer over the merged diff.

## Run state and recovery

Every run persists to `.pi/swarm/<runId>/` (`state.json`, `BRIEFING` context, `logs/`, `worktrees/`):

- `/swarm-status [runId]` — list runs or show one.
- `/swarm-merge <runId>` — retry a failed/partial merge.
- `/swarm-cleanup <runId|all>` — remove worktrees + branches (logs and state stay).
- Tools `swarm_status`, `swarm_merge`, `swarm_cleanup` expose the same to the model.

Failed and conflicted worktrees are deliberately kept — they are the resolution workspace. Cleanup is explicit, never automatic, for those.

## Manual composition

The agents `swarm-orchestrator`, `swarm-scout`, `swarm-worker`, and `swarm-reviewer` (in `agent/agents/`) let you compose the same flow by hand with the `subagent` tool: scout → plan → fan out workers with per-task `cwd` → reviewer.
