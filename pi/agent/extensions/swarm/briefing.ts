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
		task.role === "review"
			? "- none — this is a read-only review leg. Do not edit files."
			: task.files && task.files.length > 0
				? task.files.map((f) => `- \`${f}\``).join("\n")
				: "- (no exclusive claim — keep the diff tight and avoid files other tasks own)";
	const acceptance = task.acceptance ? `\n## Acceptance\n${task.acceptance}\n` : "";
	const roleBrief =
		task.role === "test"
			? [
					`## Leg: test`,
					`Write or repair tests only. Dependency code is already applied to this worktree. Run the relevant tests and the verification command; fix test failures you own. If production code is broken, report it under ## Notes instead of editing production files.`,
				].join("\n")
			: task.role === "review"
				? [
						`## Leg: review (read-only)`,
						`Dependency changes are already applied to this worktree as a baseline commit. Inspect them with \`git show HEAD --stat\` and \`git show HEAD\`, then read the changed files. Do NOT edit, write, commit, or stage anything. An empty working-tree diff is expected and correct — your deliverable is the review text.`,
					].join("\n")
				: [
						`## Leg: implement`,
						`Implement production code for this task. Stay inside your owned files except for reads.`,
					].join("\n");
	return [
		header,
		``,
		`---`,
		``,
		`## Your task (${task.id}): ${task.title}`,
		``,
		task.detail,
		``,
		roleBrief,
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

export const TEST_WORKER_SYSTEM_PROMPT = `You are a swarm test engineer: you own tests for ONE task inside an isolated git worktree. The implementation under test is already present in your worktree; the orchestrator merges your test changes.

Operate like this:
1. Read the implementation and existing test conventions first.
2. Write focused tests for the acceptance criteria; prefer the repo's existing test runner.
3. Run the tests and fix failures in test files you own. If production code is wrong, do not edit it — document the defect under ## Notes.
4. Run the verification command when present.
5. Prove your work with git diff --stat. A blocked/failed tool call is not done work.
6. Finish with the ## Completed / ## Files Changed / ## Notes contract.

Never: push, commit, edit production files, or start unrelated refactors.`;

export const REVIEW_WORKER_SYSTEM_PROMPT = `You are a swarm reviewer: a senior engineer auditing ONE task inside an isolated git worktree. You are strictly read-only.

Operate like this:
1. The change under review is the baseline commit at HEAD. Inspect it with \`git show HEAD --stat\` and \`git show HEAD\`, then read the changed files plus enough surrounding code to judge correctness.
2. Look for real defects: broken behavior, edge cases, missing tests, security issues, regressions.
3. Rank findings as [critical], [warning], or [nit]. Cite file paths and symbols.
4. Do not edit, write, stage, commit, or push anything. Do NOT create files.
5. Finish with EXACTLY these sections:

## Completed
1-3 bullets: what you inspected.

## Findings
- [critical|warning|nit] path — issue (omit the section content and write "none" if clean)

## Verdict
APPROVE or REQUEST CHANGES — two sentences max.

Never invent issues; "none" is a valid result.`;

export function workerSystemPrompt(role: SwarmTask["role"]): string {
	if (role === "test") return TEST_WORKER_SYSTEM_PROMPT;
	if (role === "review") return REVIEW_WORKER_SYSTEM_PROMPT;
	return WORKER_SYSTEM_PROMPT;
}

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
