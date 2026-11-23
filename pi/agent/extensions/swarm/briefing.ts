/** Briefing packet: the shared context every worker receives (context management core). */

import type { SwarmTask } from "./types.ts";

export interface BriefingOpts {
	goal: string;
	runId: string;
	repoMap: string;
	conventions: string;
	baseBranch?: string;
	verify?: string;
	completedSummaries: Array<{ id: string; title: string; summary: string }>;
}

const OUTPUT_CONTRACT = `Before finishing, run git diff --stat in your worktree to PROVE your changes exist. If an edit/write tool call was blocked or failed, retry it — never claim work you did not do. An empty diff means the task is NOT done: say so under ## Notes.

When finished, end with EXACTLY these sections (concise — this returns to the orchestrator, full logs stay in your worktree):

## Completed
1-5 bullets: what you did.

## Files Changed
- \`path/to/file.ts\` — what changed (one line each)

## Notes
Anything the merger or follow-up tasks must know (migrations, new deps, skipped acceptance items). Omit if none.`;

/**
 * Build the shared briefing header once per run, then per-task prompts append
 * only the task slice + compressed summaries of completed dependencies.
 * This keeps each worker's context small and disjoint (isolation) while still
 * grounding them in the same repo picture (shared context).
 */
export function buildBriefingHeader(opts: BriefingOpts): string {
	const deps =
		opts.completedSummaries.length > 0
			? opts.completedSummaries.map((d) => `### ${d.id} — ${d.title}\n${d.summary}`).join("\n\n")
			: "(none — this task starts from the base commit)";
	return [
		`# Swarm ${opts.runId} — worker briefing`,
		``,
		`## Mission (whole swarm goal)`,
		opts.goal,
		``,
		`## Repo`,
		opts.baseBranch ? `Base branch: \`${opts.baseBranch}\`` : `No git repo: work in the provided directory.`,
		``,
		`<repo-map>`,
		opts.repoMap,
		`</repo-map>`,
		``,
		`## Conventions`,
		opts.conventions,
		``,
		`## Completed dependency tasks (compressed handoffs — do not re-explore these)`,
		deps,
		``,
		opts.verify ? `## Verification\nRun \`${opts.verify}\` from your worktree root before finishing; fix failures yourself.\n` : ``,
		`## Rules of engagement`,
		`- Stay inside your owned files except for reads. Never \`git push\`, never commit (leave changes uncommitted).`,
		`- Do not touch files owned by sibling tasks. If you must, note it under ## Notes instead.`,
		`- Prefer small, complete diffs over scaffolding. No drive-by refactors.`,
		``,
		OUTPUT_CONTRACT,
	].join("\n");
}

export function buildTaskPrompt(task: SwarmTask, header: string): string {
	const owned =
		task.files && task.files.length > 0
			? task.files.map((f) => `- \`${f}\``).join("\n")
			: "- (no exclusive claim — keep the diff tight and avoid files other tasks own)";
	const acceptance = task.acceptance ? `\n## Acceptance\n${task.acceptance}\n` : "";
	return [
		header,
		``,
		`---`,
		``,
		`## Your task (${task.id}): ${task.title}`,
		``,
		task.detail,
		``,
		`## Files you own (write access)`,
		owned,
		acceptance,
	].join("\n");
}

export const WORKER_SYSTEM_PROMPT = `You are a swarm worker: a senior engineer implementing ONE task inside an isolated git worktree. Your worktree is disposable; the orchestrator merges finished work.

Operate like this:
1. Read your owned files first (briefing lists them). Skim, don't dump whole files into reasoning.
2. Implement the task completely and minimally.
3. If a verification command is given, run it and fix failures before finishing.
4. Keep a short SCRATCHPAD.md in the worktree root if you need working notes (it is yours alone).
5. Prove your work: run git diff --stat and confirm your files actually changed. A blocked/failed tool call is not done work — retry it, or report FAILED honestly.
6. Finish with the ## Completed / ## Files Changed / ## Notes contract from the briefing — nothing else after it.

Never: push, commit, edit files outside your ownership, or start unrelated refactors.`;

export const FIXER_SUFFIX = (verifyOutput: string) => [
	``,
	`---`,
	``,
	`## Fixer pass (retry)`,
	`Your previous attempt failed verification. The output (tail) is below — fix the failures, keep the same file ownership, and finish with the output contract again.`,
	``,
	"```",
	verifyOutput.slice(-3000),
	"```",
].join("\n");
