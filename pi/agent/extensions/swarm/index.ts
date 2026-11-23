/**
 * Swarm mode: an orchestrator that splits a goal into parallel tasks and fans
 * out to isolated `pi` subagents, one per git worktree.
 *
 * Mechanisms:
 * - Orchestrated decomposition (LLM planner -> JSON task graph, or caller-supplied tasks)
 * - Dependency waves (topological scheduling, parallel within a wave)
 * - Git worktrees (one branch + checkout per task, merged back as patches)
 * - Context management (shared briefing packet, per-task budgets, compressed
 *   handoffs between waves, digests-only back to the main context, full logs on disk)
 * - File ownership map (overlap detection before anyone writes)
 * - Verify + one fixer retry per task, then ordered merge with conflict capture
 * - Optional reviewer pass over the merged result
 * - Persistent run state (.pi/swarm/<runId>/) + status/merge/cleanup tools & commands
 */

import {
	getMarkdownTheme,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { buildBriefingHeader, buildTaskPrompt, FIXER_SUFFIX, WORKER_SYSTEM_PROMPT } from "./briefing.ts";
import { decomposeGoal, remapDependencies, resolveModel, type DecomposeCtx } from "./decompose.ts";
import { createWorktrees, detectGit, readConventions, removeWorktree, repoMap, taskLogPath, worktreeDiff } from "./git.ts";
import { mergeTasks, verifyWorktree } from "./merge.ts";
import { initRunDir, listRuns, loadState, runDir, saveState } from "./state.ts";
import {
	DEFAULT_TASK_BUDGET_CHARS,
	DEFAULT_TIMEOUT_MINUTES,
	DEFAULT_WORKERS,
	findOwnershipConflicts,
	MAX_TIMEOUT_MINUTES,
	MAX_WORKERS,
	normalizeTasks,
	newRunId,
	groupWaves,
	computeWaves,
	type SwarmDetails,
	type SwarmRunState,
	type SwarmTask,
	type SwarmTaskInput,
} from "./types.ts";
import { digestOutput, mapWithConcurrencyLimit, runWorker } from "./worker.ts";

// ---------------------------------------------------------------------------
// Shared driver types
// ---------------------------------------------------------------------------

interface SwarmRequest {
	goal: string;
	tasks?: SwarmTaskInput[];
	workerModel?: string;
	plannerModel?: string;
	maxWorkers: number;
	sequential: boolean;
	useWorktrees: boolean;
	verify?: string;
	review: boolean;
	timeoutMinutes: number;
	keepWorktrees: boolean;
	dryRun: boolean;
	taskBudgetChars: number;
}

interface DriverCtx {
	cwd: string;
	model?: { provider: string; id: string } | null;
	thinkingLevel?: string;
	signal?: AbortSignal;
	modelRegistry: DecomposeCtx["modelRegistry"];
	hasUI: boolean;
	ui: {
		notify(msg: string, level: "info" | "warning" | "error"): void;
		confirm(title: string, body: string): Promise<boolean>;
	};
}

type ProgressFn = (partial: { content: Array<{ type: "text"; text: string }>; details: SwarmDetails }) => void;

function toDetails(state: SwarmRunState): SwarmDetails {
	return {
		runId: state.runId,
		status: state.status,
		tasks: state.tasks.map((t) => ({
			id: t.id,
			title: t.title,
			status: t.status,
			wave: t.wave,
			summary: t.summary,
			filesChanged: t.filesChanged,
			error: t.error,
		})),
		mergeReport: state.mergeReport,
		runDir: runDir(state.cwd, state.runId),
	};
}

function summarizeOutput(output: string): string {
	// Prefer the ## Completed section the worker contract requires.
	const m = /## Completed\s*\n([\s\S]*?)(?=\n## |$)/.exec(output);
	const section = (m?.[1] ?? output).trim().split("\n").filter(Boolean).slice(0, 4).join(" / ");
	return section.replace(/^[-*\d.)\s]+/, "").slice(0, 220) || "(no summary)";
}

function formatElapsed(ms: number): string {
	const secs = Math.max(0, Math.round(ms / 1000));
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	return `${mins}m${String(secs % 60).padStart(2, "0")}s`;
}

/**
 * Live progress display for the /swarm command. The orchestrator takes minutes
 * (planning, workers, verify, merge), so the footer + an above-editor widget
 * show phase, elapsed time, and per-task status instead of going silent after
 * the wizard closes.
 */
function createSwarmProgressUI(
	ctx: ExtensionCommandContext,
	goal: string,
): { onProgress: ProgressFn; finish: () => void } {
	const key = "swarm-progress";
	const startedAt = Date.now();
	let details: SwarmDetails | undefined;
	let lastEvent = `planning · ${goal.slice(0, 90)}`;
	let renderTimer: ReturnType<typeof setTimeout> | undefined;
	let lastRender = 0;
	let finished = false;

	const icon = (status: string) =>
		status === "merged" || status === "completed"
			? "✓"
			: status === "failed" || status === "merge-conflict"
				? "✗"
				: status === "running" || status === "verifying"
					? "•"
					: "○";

	const render = () => {
		renderTimer = undefined;
		if (finished) return;
		lastRender = Date.now();
		const elapsed = formatElapsed(Date.now() - startedAt);
		const tasks = details?.tasks ?? [];
		const done = tasks.filter((t) => t.status === "completed" || t.status === "merged").length;
		const status = details?.status ?? "planning";
		const counts = tasks.length > 0 ? ` · ${done}/${tasks.length} done` : "";
		ctx.ui.setStatus(key, `swarm ${status}${counts} · ${elapsed}`);

		const lines = [`swarm · ${status}${counts} · ${elapsed}`, lastEvent.slice(0, 120)];
		const shown = tasks.slice(0, 6);
		for (const t of shown) {
			const suffix =
				t.status === "failed" && t.error
					? ` — ${t.error.slice(0, 70)}`
					: t.summary
						? ` — ${t.summary.slice(0, 70)}`
						: "";
			lines.push(`${icon(t.status)} ${t.id} ${t.title.slice(0, 64)}${suffix}`);
		}
		if (tasks.length > shown.length) lines.push(`… +${tasks.length - shown.length} more task(s)`);
		if (details?.runDir) lines.push(`logs: ${details.runDir}`);
		ctx.ui.setWidget(key, lines);
	};

	const schedule = () => {
		if (renderTimer || finished) return;
		const wait = Math.max(0, 100 - (Date.now() - lastRender));
		renderTimer = setTimeout(render, wait);
	};

	// Keep the elapsed clock moving even while a worker is quietly thinking.
	const tick = setInterval(render, 1000);
	(tick as { unref?: () => void }).unref?.();
	render();

	return {
		onProgress: (partial) => {
			details = partial.details;
			const text = partial.content
				.map((c) => c.text)
				.join(" ")
				.trim();
			if (text) lastEvent = text;
			schedule();
		},
		finish: () => {
			finished = true;
			if (renderTimer) clearTimeout(renderTimer);
			clearInterval(tick);
			ctx.ui.setWidget(key, undefined);
			ctx.ui.setStatus(key, undefined);
		},
	};
}

// ---------------------------------------------------------------------------
// The orchestrator
// ---------------------------------------------------------------------------

async function runSwarm(
	pi: ExtensionAPI,
	dctx: DriverCtx,
	req: SwarmRequest,
	onProgress?: ProgressFn,
): Promise<{ report: string; state: SwarmRunState; isError: boolean }> {
	const emit = (state: SwarmRunState) => onProgress?.({ content: [{ type: "text", text: reportLine(state) }], details: toDetails(state) });
	const runId = newRunId();
	const dir = await initRunDir(dctx.cwd, runId);

	const state: SwarmRunState = {
		runId,
		goal: req.goal,
		status: "planning",
		createdAt: Date.now(),
		cwd: dctx.cwd,
		worktreesUsed: false,
		verify: req.verify,
		tasks: [],
	};
	await saveState(dctx.cwd, state);
	emit(state);

	// -- environment ---------------------------------------------------------
	const git = await detectGit(pi.exec, dctx.cwd);
	const worktreesUsed = req.useWorktrees && git.isRepo;
	state.gitRoot = git.root;
	state.baseBranch = git.branch;
	state.baseCommit = git.commit;
	state.worktreesUsed = worktreesUsed;

	const notes: string[] = [];
	if (req.useWorktrees && !git.isRepo) notes.push("not a git repo — running in shared directory with file-ownership only");
	if (git.dirty) notes.push(`working tree is dirty (${git.branch}); worktrees branch from HEAD, uncommitted changes stay behind`);

	const [map, conventions] = worktreesUsed
		? await Promise.all([repoMap(pi.exec, dctx.cwd, git.root!), readConventions(pi.exec, git.root!)])
		: ["(worktrees disabled — no repo map)", "(no conventions lookup without a repo)"];

	// -- model selection --------------------------------------------------------
	// Fail fast on unknown models: a bad worker model would otherwise surface as
	// N identical subprocess failures, and a bad planner model as a silent fallback.
	const failModels = async (report: string) => {
		state.status = "failed";
		state.mergeReport = report;
		await saveState(dctx.cwd, state);
		return { report: `Swarm ${runId} failed: ${report}`, state, isError: true };
	};
	const checkAuth = (label: string, model: unknown, canonical: string): string | null => {
		try {
			if (dctx.modelRegistry.hasConfiguredAuth && !dctx.modelRegistry.hasConfiguredAuth(model)) {
				return `no API key configured for ${label} model ${canonical}`;
			}
		} catch {
			/* auth check is best-effort; the call itself will report */
		}
		return null;
	};
	let planner: { model: unknown; canonical: string } | null = null;
	if (req.plannerModel) {
		planner = resolveModel(dctx.modelRegistry, req.plannerModel);
		if (!planner) return failModels(`unknown planner model "${req.plannerModel}" — use provider/id format, e.g. openai/gpt-6-luna`);
		const authErr = checkAuth("planner", planner.model, planner.canonical);
		if (authErr) return failModels(authErr);
		notes.push(`planner model: ${planner.canonical}`);
	}
	let workerModelArg: string | undefined;
	if (req.workerModel) {
		const resolved = resolveModel(dctx.modelRegistry, req.workerModel);
		if (!resolved) return failModels(`unknown worker model "${req.workerModel}" — use provider/id format, e.g. openai/gpt-6-luna`);
		const authErr = checkAuth("worker", resolved.model, resolved.canonical);
		if (authErr) return failModels(authErr);
		workerModelArg = resolved.canonical;
		notes.push(`worker model: ${workerModelArg}`);
	}

	// -- decomposition -------------------------------------------------------
	let tasks: SwarmTask[];
	let fallbackNote = "";
	if (req.tasks && req.tasks.length > 0) {
		tasks = normalizeTasks(req.tasks.slice(0, 12));
		notes.push(`${tasks.length} caller-supplied tasks (no planner pass)`);
	} else {
		const repoContext = `${map.slice(0, 4000)}\n\n${conventions.slice(0, 1500)}`;
		const { tasks: inputs, fallback, rawReply } = await decomposeGoal(dctx, req.goal, repoContext, planner?.model);
		tasks = normalizeTasks(inputs);
		if (fallback) {
			fallbackNote = rawReply ?? "planner fallback";
			notes.push(`planner fallback: ${fallbackNote.slice(0, 160)}`);
		}
	}
	// Remap title-based dependsOn onto ids, then schedule.
	remapDependencies(
		tasks.map((t) => t.title),
		tasks.map((t) => t.id),
		tasks,
	);
	try {
		computeWaves(tasks);
	} catch {
		for (const t of tasks) {
			t.dependsOn = [];
			t.wave = 0;
		}
		notes.push("dependency cycle detected — flattened to a single wave");
	}
	const conflicts = findOwnershipConflicts(tasks);
	if (conflicts.length > 0) {
		notes.push(
			`file-ownership overlaps (merge risk): ${conflicts.map((c) => `${c.file} (${c.tasks.join("+")})`).join("; ").slice(0, 300)}`,
		);
	}
	state.tasks = tasks;
	state.status = "running";
	await saveState(dctx.cwd, state);
	emit(state);

	const waves = groupWaves(tasks);
	const concurrency = req.sequential ? 1 : Math.max(1, Math.min(req.maxWorkers, MAX_WORKERS));
	const dispatchModel = workerModelArg ?? (dctx.model ? `${dctx.model.provider}/${dctx.model.id}` : undefined);

	if (req.dryRun) {
		state.status = "done";
		state.mergeReport = "dry run — no workers spawned, no worktrees created";
		await saveState(dctx.cwd, state);
		return { report: planReport(state, waves, notes, dir), state, isError: false };
	}

	// -- worktrees -----------------------------------------------------------
	if (worktreesUsed) {
		try {
			await createWorktrees(
				pi.exec,
				{ cwd: dctx.cwd, runId, baseCommit: git.commit, tasks },
				(msg) => onProgress?.({ content: [{ type: "text", text: msg }], details: toDetails(state) }),
			);
		} catch (err) {
			state.status = "failed";
			await saveState(dctx.cwd, state);
			return { report: `Swarm ${runId} failed during worktree setup: ${String(err)}`, state, isError: true };
		}
		await saveState(dctx.cwd, state);
	}

	// -- waves ----------------------------------------------------------------
	const timeoutMs = Math.max(1, Math.min(req.timeoutMinutes, MAX_TIMEOUT_MINUTES)) * 60_000;

	for (const wave of waves) {
		const completedSoFar = tasks
			.filter((t) => t.status === "merged" || t.status === "completed")
			.map((t) => ({ id: t.id, title: t.title, summary: t.summary ?? "(no summary)" }));
		const header = buildBriefingHeader({
			goal: req.goal,
			runId,
			repoMap: map.slice(0, 6000),
			conventions: conventions.slice(0, 2000),
			baseBranch: git.branch,
			verify: req.verify,
			completedSummaries: completedSoFar,
		});

		await mapWithConcurrencyLimit(wave, concurrency, async (task) => {
			task.status = "running";
			await saveState(dctx.cwd, state);
			const taskCwd = task.worktree ?? dctx.cwd;
			const prompt = buildTaskPrompt(task, header);
			const progress = (msg: string) =>
				onProgress?.({ content: [{ type: "text", text: `[${runId}] ${msg}` }], details: toDetails(state) });

			let res = await runWorker({
				taskId: task.id,
				taskTitle: task.title,
				prompt,
				cwd: taskCwd,
				systemPrompt: WORKER_SYSTEM_PROMPT,
				model: dispatchModel,
				thinking: dctx.thinkingLevel,
				timeoutMs,
				signal: dctx.signal,
				logPath: taskLogPath(dctx.cwd, runId, task.id),
				onProgress: progress,
			});

			if (res.status === "aborted") {
				task.status = "failed";
				task.error = "aborted";
				await saveState(dctx.cwd, state);
				return;
			}

			// Verify (worktree runs only) + one fixer retry.
			if (res.status === "completed" && task.worktree && req.verify) {
				task.status = "verifying";
				const check = await verifyWorktree(pi.exec, task.worktree, req.verify, task.id, progress);
				task.verifyOutput = check.output;
				if (!check.ok && !task.retried) {
					task.retried = true;
					progress(`worker ${task.id} failed verification — one fixer retry`);
					res = await runWorker({
						taskId: task.id,
						taskTitle: `${task.title} (fixer retry)`,
						prompt: `${prompt}${FIXER_SUFFIX(check.output)}`,
						cwd: taskCwd,
						systemPrompt: WORKER_SYSTEM_PROMPT,
						model: dispatchModel,
						thinking: dctx.thinkingLevel,
						timeoutMs,
						signal: dctx.signal,
						logPath: taskLogPath(dctx.cwd, runId, `${task.id}-retry`),
						onProgress: progress,
					});
					if (res.status === "completed") {
						const recheck = await verifyWorktree(pi.exec, task.worktree!, req.verify, task.id, progress);
						task.verifyOutput = recheck.output;
						if (!recheck.ok) {
							res.status = "failed";
							res.errorMessage = `verification still failing after retry:\n${recheck.output.slice(-800)}`;
						}
					}
				} else if (!check.ok) {
					res.status = "failed";
					res.errorMessage = `verification failed:\n${check.output.slice(-800)}`;
				}
			}

			if (res.status === "completed") {
				task.status = "completed";
				task.summary = summarizeOutput(res.output);
				task.usage = { input: res.usage.input, output: res.usage.output, cost: res.usage.cost, turns: res.usage.turns };
				// Persist the digest next to the full log for handoffs that outlive this context.
				const { appendFile } = await import("node:fs/promises");
				await appendFile(
					taskLogPath(dctx.cwd, runId, task.id),
					`\n\n# --- digest ---\n${digestOutput(res.output, req.taskBudgetChars)}\n`,
				).catch(() => {});
			} else {
				task.status = "failed";
				task.error = (res.errorMessage ?? res.output).slice(0, 600);
			}
			await saveState(dctx.cwd, state);
			emit(state);
		});
	}

	// -- merge -----------------------------------------------------------------
	state.status = "merging";
	await saveState(dctx.cwd, state);
	if (worktreesUsed) {
		const outcome = await mergeTasks(pi.exec, dctx.cwd, tasks, {
			keepWorktrees: req.keepWorktrees,
			onEvent: (msg) => onProgress?.({ content: [{ type: "text", text: `[${runId}] ${msg}` }], details: toDetails(state) }),
		});
		state.mergeReport = outcome.report;
	} else {
		// No worktrees: workers edited the shared tree in place. Just record diffs.
		for (const t of tasks) {
			if (t.status === "completed") {
				t.status = "merged";
				t.filesChanged = t.files ?? [];
			}
		}
		state.mergeReport = "no worktrees — workers edited the shared tree directly; review with git status/diff";
	}

	// -- optional reviewer ------------------------------------------------------
	let reviewSection = "";
	if (req.review && git.isRepo && git.commit) {
		const stat = await pi.exec("git", ["diff", "--stat", git.commit], { cwd: dctx.cwd, timeout: 30_000 }).catch(() => null);
		const diffStat = stat && stat.code === 0 ? stat.stdout.trim().slice(0, 3000) : "(diff unavailable)";
		if (diffStat) {
			const review = await runWorker({
				taskId: "review",
				taskTitle: "review merged swarm result",
				prompt: [
					`# Review task`,
					`The swarm implemented this goal: ${req.goal}`,
					`Changed files vs base ${git.commit.slice(0, 8)} (stat):`,
					"```",
					diffStat,
					"```",
					`Read the changed files in ${dctx.cwd} and report: Critical issues (must fix), Warnings (should fix), and a 2-sentence verdict. Do NOT modify anything.`,
				].join("\n"),
				cwd: dctx.cwd,
				systemPrompt: "You are a senior code reviewer. Read-only: never modify files, never commit, never push.",
				model: dispatchModel,
				timeoutMs: Math.min(timeoutMs, 10 * 60_000),
				signal: dctx.signal,
				logPath: taskLogPath(dctx.cwd, runId, "review"),
			}).catch(() => null);
			if (review && review.status === "completed" && review.output.trim() && review.output !== "(no output)") {
				reviewSection = `\n## Reviewer verdict\n${digestOutput(review.output, 3000)}`;
			}
		}
	}

	const failed = tasks.filter((t) => t.status === "failed" || t.status === "merge-conflict");
	state.status = failed.length === 0 ? "done" : tasks.some((t) => t.status === "merged") ? "partial" : "failed";
	await saveState(dctx.cwd, state);

	try {
		pi.appendEntry("swarm-run", {
			runId,
			goal: req.goal.slice(0, 500),
			status: state.status,
			tasks: tasks.map((t) => `${t.id}:${t.status}`).join(","),
		});
	} catch {
		/* session persistence is best-effort */
	}

	return { report: finalReport(state, notes, dir, reviewSection, req), state, isError: state.status === "failed" };
}

function reportLine(state: SwarmRunState): string {
	if (state.tasks.length === 0) return `Swarm ${state.runId}: ${state.status}…`;
	const done = state.tasks.filter((t) => ["completed", "merged"].includes(t.status)).length;
	return `Swarm ${state.runId}: ${done}/${state.tasks.length} tasks done (status: ${state.status})`;
}

function planReport(state: SwarmRunState, waves: SwarmTask[][], notes: string[], dir: string): string {
	const waveLines = waves.map((w, i) => `wave ${i} [${w.map((t) => t.id).join(", ")}]: ${w.map((t) => t.title).join(" | ")}`);
	return [
		`Swarm ${state.runId} — DRY RUN (no workers spawned)`,
		`Goal: ${state.goal}`,
		`Worktrees: ${state.worktreesUsed ? "yes" : "no"}${state.baseBranch ? ` (from ${state.baseBranch}@${state.baseCommit?.slice(0, 8)})` : ""}`,
		``,
		`Plan (${state.tasks.length} tasks, ${waves.length} waves):`,
		...state.tasks.map(
			(t) => `- ${t.id} (wave ${t.wave}): ${t.title}${t.files?.length ? ` [${t.files.join(", ")}]` : ""}${t.dependsOn?.length ? ` after ${t.dependsOn.join(",")}` : ""}`,
		),
		``,
		...waveLines,
		notes.length ? `\nNotes:\n- ${notes.join("\n- ")}` : "",
		`\nRun dir: ${dir}`,
	].join("\n");
}

function finalReport(state: SwarmRunState, notes: string[], dir: string, review: string, req: SwarmRequest): string {
	const icon = (s: string) => (s === "merged" || s === "completed" ? "✓" : s === "failed" || s === "merge-conflict" ? "✗" : "•");
	const lines = [
		`Swarm ${state.runId}: ${state.status.toUpperCase()} — ${state.tasks.filter((t) => t.status === "merged").length}/${state.tasks.length} merged`,
		`Goal: ${state.goal}`,
		`Mode: ${state.worktreesUsed ? `worktrees from ${state.baseBranch}@${state.baseCommit?.slice(0, 8)}` : "shared tree"}${req.verify ? `, verify: \`${req.verify}\`` : ""}`,
		``,
		...state.tasks.map((t) => {
			const extra =
				t.status === "merged" || t.status === "completed"
					? ` — ${t.summary ?? ""}${t.filesChanged?.length ? ` (${t.filesChanged.length} files)` : ""}`
					: t.status === "failed"
						? ` — FAILED: ${(t.error ?? "").slice(0, 200)}`
						: t.status === "merge-conflict"
							? ` — CONFLICT (worktree kept at ${t.worktree})`
							: ` — ${t.status}`;
			return `${icon(t.status)} ${t.id} ${t.title}${extra}`;
		}),
		``,
		`Merge:\n${state.mergeReport ?? "(none)"}`,
		review,
		notes.length ? `\nNotes:\n- ${notes.join("\n- ")}` : "",
		`\nFull logs: ${dir}/logs/ — state: ${dir}/state.json`,
		state.status !== "done"
			? `Next: /swarm-merge ${state.runId} to retry the merge, /swarm-cleanup ${state.runId} to remove worktrees`
			: `Cleanup: /swarm-cleanup ${state.runId}`,
	].filter(Boolean);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Tool + command schemas
// ---------------------------------------------------------------------------

const SwarmTaskSchema = Type.Object({
	title: Type.String({ description: "Short task title" }),
	detail: Type.String({ description: "Full implementation brief: exact files, functions, done criteria" }),
	files: Type.Optional(Type.Array(Type.String(), { description: "Files this task owns (exclusive write access)" })),
	dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Task ids that must finish first (t1, t2…)" })),
	acceptance: Type.Optional(Type.String({ description: "How to tell the task is done" })),
});

const SwarmParams = Type.Object({
	goal: Type.String({ description: "The overall goal to implement" }),
	tasks: Type.Optional(
		Type.Array(SwarmTaskSchema, {
			description: "Pre-decomposed tasks (skip the planner pass). Ids t1..tn assigned in order.",
		}),
	),
	maxWorkers: Type.Optional(Type.Number({ description: "Max parallel workers, 1-8. Default: 4" })),
	sequential: Type.Optional(Type.Boolean({ description: "Run one worker at a time. Default: false" })),
	useWorktrees: Type.Optional(Type.Boolean({ description: "Isolate each task in a git worktree. Default: true" })),
	verify: Type.Optional(Type.String({ description: "Shell command run in each worktree before merge (e.g. npm test)" })),
	review: Type.Optional(Type.Boolean({ description: "Reviewer pass over the merged result. Default: false" })),
	timeoutMinutes: Type.Optional(Type.Number({ description: "Per-worker timeout in minutes, max 60. Default: 15" })),
	workerModel: Type.Optional(Type.String({ description: "Model for worker subagents as provider/id (e.g. openai/gpt-6-luna). Default: inherit the current session model" })),
	plannerModel: Type.Optional(Type.String({ description: "Model for the decomposition/planner call as provider/id. Default: current session model" })),
	keepWorktrees: Type.Optional(Type.Boolean({ description: "Keep worktrees after merge. Default: false" })),
	dryRun: Type.Optional(Type.Boolean({ description: "Plan only: decompose and show waves without spawning workers" })),
});

function paramsToRequest(params: {
	goal: string;
	tasks?: SwarmTaskInput[];
	maxWorkers?: number;
	sequential?: boolean;
	useWorktrees?: boolean;
	verify?: string;
	review?: boolean;
	timeoutMinutes?: number;
	workerModel?: string;
	plannerModel?: string;
	keepWorktrees?: boolean;
	dryRun?: boolean;
}): SwarmRequest {
	return {
		goal: params.goal,
		tasks: params.tasks,
		maxWorkers: Math.max(1, Math.min(params.maxWorkers ?? DEFAULT_WORKERS, MAX_WORKERS)),
		sequential: params.sequential ?? false,
		useWorktrees: params.useWorktrees ?? true,
		verify: params.verify?.trim() || undefined,
		review: params.review ?? false,
		timeoutMinutes: Math.max(1, Math.min(params.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES, MAX_TIMEOUT_MINUTES)),
		workerModel: params.workerModel?.trim() || undefined,
		plannerModel: params.plannerModel?.trim() || undefined,
		keepWorktrees: params.keepWorktrees ?? false,
		dryRun: params.dryRun ?? false,
		taskBudgetChars: DEFAULT_TASK_BUDGET_CHARS,
	};
}

function driverCtxFromTool(ctx: ExtensionToolContext): DriverCtx {
	return {
		cwd: ctx.cwd,
		model: ctx.model ?? null,
		thinkingLevel: (ctx as unknown as { thinkingLevel?: string }).thinkingLevel,
		signal: ctx.signal ?? undefined,
		modelRegistry: ctx.modelRegistry as unknown as DecomposeCtx["modelRegistry"],
		hasUI: ctx.hasUI,
		ui: { notify: ctx.ui.notify.bind(ctx.ui), confirm: ctx.ui.confirm.bind(ctx.ui) },
	};
}

function driverCtxFromCommand(ctx: ExtensionCommandContext): DriverCtx {
	return {
		cwd: ctx.cwd,
		model: ctx.model ?? null,
		signal: undefined,
		modelRegistry: ctx.modelRegistry as unknown as DecomposeCtx["modelRegistry"],
		hasUI: ctx.hasUI,
		ui: { notify: ctx.ui.notify.bind(ctx.ui), confirm: ctx.ui.confirm.bind(ctx.ui) },
	};
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function swarmExtension(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "swarm",
		label: "Swarm",
		description: [
			"Run a goal as a parallel swarm: decompose into tasks, fan out to isolated subagents (one git worktree each), verify, and merge back.",
			"Use swarm when a task splits into 2+ independent pieces (multi-file features, parallel refactors, test+impl, docs+code).",
			"Do NOT use for single-file tweaks or strictly sequential work — the orchestration overhead is not worth it.",
			"Returns a digest only (full worker logs stay on disk) to protect main-context tokens.",
		].join(" "),
		parameters: SwarmParams,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			void toolCallId;
			if (!params.goal?.trim()) {
				return {
					content: [{ type: "text", text: "swarm needs a non-empty goal." }],
					details: { runId: "none", status: "failed", tasks: [], isError: true } satisfies SwarmDetails,
					isError: true,
				};
			}
			const dctx = driverCtxFromTool(ctx);
			dctx.signal = signal ?? undefined;
			const req = paramsToRequest(params);
			const { report, state, isError } = await runSwarm(pi, dctx, req, (partial) =>
				onUpdate?.({ content: partial.content, details: partial.details }),
			);
			return { content: [{ type: "text", text: report }], details: toDetails(state), isError };
		},
		renderCall(args, theme) {
			let text = `${theme.fg("toolTitle", theme.bold("swarm"))} ${theme.fg("accent", String(args.goal ?? "").slice(0, 80))}`;
			const flags: string[] = [];
			if (args.workerModel) flags.push(`workers: ${args.workerModel}`);
			if (args.plannerModel) flags.push(`planner: ${args.plannerModel}`);
			if (args.sequential) flags.push("sequential");
			if (args.useWorktrees === false) flags.push("no-worktree");
			if (args.dryRun) flags.push("dry-run");
			if (args.maxWorkers) flags.push(`${args.maxWorkers} workers`);
			if (args.verify) flags.push(`verify: ${args.verify}`);
			if (flags.length) text += theme.fg("muted", ` [${flags.join(", ")}]`);
			return new Text(text, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const details = result.details as SwarmDetails | undefined;
			if (!details || details.tasks.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}
			const mdTheme = getMarkdownTheme();
			const icon = (s: string) =>
				s === "merged" || s === "completed" ? theme.fg("success", "✓") : s === "failed" || s === "merge-conflict" ? theme.fg("error", "✗") : theme.fg("warning", "•");
			if (!expanded) {
				let text = `${theme.fg("toolTitle", theme.bold("swarm"))} ${theme.fg("accent", details.runId)} ${theme.fg("muted", details.status)}`;
				for (const t of details.tasks) {
					text += `\n${icon(t.status)} ${theme.fg("accent", t.id)} ${t.title}`;
					if (t.status === "failed" && t.error) text += ` ${theme.fg("error", t.error.slice(0, 100))}`;
					else if (t.summary) text += ` ${theme.fg("dim", t.summary.slice(0, 100))}`;
				}
				if (details.mergeReport) text += `\n${theme.fg("dim", details.mergeReport.split("\n")[0])}`;
				return new Text(text, 0, 0);
			}
			const c = new Container();
			c.addChild(new Text(`${theme.fg("toolTitle", theme.bold("swarm"))} ${theme.fg("accent", details.runId)} ${theme.fg("muted", details.status)}`, 0, 0));
			for (const t of details.tasks) {
				c.addChild(new Spacer(1));
				c.addChild(new Text(`${icon(t.status)} ${theme.fg("accent", `${t.id} (wave ${t.wave})`)} ${t.title}`, 0, 0));
				if (t.summary) c.addChild(new Text(theme.fg("dim", t.summary), 0, 0));
				if (t.filesChanged?.length) c.addChild(new Text(theme.fg("muted", `files: ${t.filesChanged.join(", ").slice(0, 300)}`), 0, 0));
				if (t.error) c.addChild(new Text(theme.fg("error", t.error.slice(0, 500)), 0, 0));
			}
			if (details.mergeReport) {
				c.addChild(new Spacer(1));
				c.addChild(new Markdown(`**Merge**\n${details.mergeReport}`, 0, 0, mdTheme));
			}
			if (details.runDir) c.addChild(new Text(theme.fg("dim", `run dir: ${details.runDir}`), 0, 0));
			return c;
		},
	});

	pi.registerTool({
		name: "swarm_status",
		label: "Swarm status",
		description: "Show status of a swarm run (or list recent runs when runId is omitted). Reads .pi/swarm/<runId>/state.json.",
		parameters: Type.Object({
			runId: Type.Optional(Type.String({ description: "Run id; omit to list recent runs" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!params.runId) {
				const runs = await listRuns(ctx.cwd);
				if (runs.length === 0) return { content: [{ type: "text", text: "No swarm runs yet." }], details: { runs: [] } };
				const lines: string[] = [];
				for (const r of runs.slice(0, 10)) {
					const s = await loadState(ctx.cwd, r.runId);
					lines.push(
						s
							? `${s.runId}: ${s.status} — ${s.tasks.filter((t) => t.status === "merged").length}/${s.tasks.length} merged — ${s.goal.slice(0, 80)}`
							: `${r.runId}: (unreadable state)`,
					);
				}
				return { content: [{ type: "text", text: lines.join("\n") }], details: { runs: lines } };
			}
			const s = await loadState(ctx.cwd, params.runId);
			if (!s) {
				return { content: [{ type: "text", text: `No swarm run "${params.runId}".` }], details: {}, isError: true };
			}
			return { content: [{ type: "text", text: finalReport(s, [], runDir(ctx.cwd, s.runId), "", paramsToRequest({ goal: s.goal })) }], details: toDetails(s) };
		},
	});

	pi.registerTool({
		name: "swarm_merge",
		label: "Swarm merge",
		description: "Retry merging a swarm run's completed worktrees into the main checkout. Keeps conflicting worktrees for manual resolution.",
		parameters: Type.Object({
			runId: Type.String({ description: "Run id to merge" }),
			keepWorktrees: Type.Optional(Type.Boolean({ description: "Keep worktrees after merge. Default: false" })),
		}),
		async execute(_id, params, _signal, onUpdate, ctx) {
			const s = await loadState(ctx.cwd, params.runId);
			if (!s) {
				return { content: [{ type: "text", text: `No swarm run "${params.runId}".` }], details: {}, isError: true };
			}
			// Re-check diffs so merge reflects current worktree contents.
			for (const t of s.tasks) {
				if ((t.status === "completed" || t.status === "merge-conflict") && t.worktree) {
					const diff = await worktreeDiff(pi.exec, t.worktree).catch(() => null);
					t.filesChanged = diff?.files ?? [];
					if (t.status === "merge-conflict") t.status = "completed";
				}
			}
			const outcome = await mergeTasks(pi.exec, ctx.cwd, s.tasks, {
				keepWorktrees: params.keepWorktrees ?? false,
				onEvent: (msg) => onUpdate?.({ content: [{ type: "text", text: msg }], details: toDetails(s) }),
			});
			s.mergeReport = outcome.report;
			const failed = s.tasks.filter((t) => t.status === "failed" || t.status === "merge-conflict");
			s.status = failed.length === 0 ? "done" : s.tasks.some((t) => t.status === "merged") ? "partial" : "failed";
			await saveState(ctx.cwd, s);
			return {
				content: [{ type: "text", text: `Swarm ${s.runId} merge: ${s.status}\n${outcome.report}` }],
				details: toDetails(s),
				isError: s.status === "failed",
			};
		},
	});

	pi.registerTool({
		name: "swarm_cleanup",
		label: "Swarm cleanup",
		description: "Remove a swarm run's worktrees/branches (keeps state.json + logs). Pass runId or 'all'.",
		parameters: Type.Object({
			runId: Type.String({ description: "Run id or 'all'" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const ids =
				params.runId === "all" ? (await listRuns(ctx.cwd)).map((r) => r.runId) : [params.runId];
			const removed: string[] = [];
			for (const id of ids) {
				const s = await loadState(ctx.cwd, id);
				if (!s) continue;
				for (const t of s.tasks) {
					if (t.worktree) {
						await removeWorktree(pi.exec, ctx.cwd, t.worktree, t.branch);
						t.worktree = undefined;
					}
				}
				await saveState(ctx.cwd, s);
				removed.push(id);
			}
			await pi.exec("git", ["worktree", "prune"], { cwd: ctx.cwd, timeout: 30_000 }).catch(() => null);
			return {
				content: [{ type: "text", text: removed.length ? `Cleaned worktrees for: ${removed.join(", ")}` : "Nothing to clean." }],
				details: { cleaned: removed },
			};
		},
	});

	// -- slash commands --------------------------------------------------------
	pi.registerCommand("swarm", {
		description: "Fan out a goal to parallel subagents in git worktrees. Interactive wizard: /swarm <goal>, then pick models and options.",
		handler: async (args, ctx) => {
			const goal = args.trim();
			if (!goal) {
				ctx.ui.notify("Usage: /swarm <goal> — models and options are picked interactively.", "warning");
				return;
			}
			if (!ctx.hasUI) {
				ctx.ui.notify("Swarm setup is interactive — ask the model to use the swarm tool instead.", "warning");
				return;
			}
			const picked = await pickSwarmModels(ctx, {});
			if (!picked) {
				ctx.ui.notify("Swarm cancelled.", "info");
				return;
			}
			const workerCount = await ctx.ui.select("Max parallel workers", ["4 (recommended)", "2", "1 (sequential)", "6", "8"]);
			if (workerCount === undefined) {
				ctx.ui.notify("Swarm cancelled.", "info");
				return;
			}
			const maxWorkers = Number.parseInt(workerCount, 10) || DEFAULT_WORKERS;
			const verifyInput = await ctx.ui.input("Verification command", "e.g. npm test — empty skips verification");
			if (verifyInput === undefined) {
				ctx.ui.notify("Swarm cancelled.", "info");
				return;
			}
			const review = await ctx.ui.confirm(
				"Reviewer pass?",
				"Spawn a read-only reviewer over the merged diff. Slower, safer.",
			);
			const git = await detectGit(pi.exec, ctx.cwd);
			if (git.isRepo && git.dirty) {
				const ok = await ctx.ui.confirm(
					"Dirty working tree",
					`Branch ${git.branch} has uncommitted changes. Swarm worktrees will branch from HEAD without them. Continue?`,
				);
				if (!ok) return;
			}
			ctx.ui.notify(`Swarm starting: ${goal.slice(0, 120)}`, "info");
			const dctx = driverCtxFromCommand(ctx);
			const progress = createSwarmProgressUI(ctx, goal);
			let report: string;
			let state: SwarmRunState | null;
			try {
				({ report, state } = await runSwarm(
					pi,
					dctx,
					{
						goal,
						maxWorkers,
						sequential: maxWorkers === 1,
						useWorktrees: true,
						verify: verifyInput.trim() || undefined,
						review,
						workerModel: picked.workerModel,
						plannerModel: picked.plannerModel,
						timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
						keepWorktrees: false,
						dryRun: false,
						taskBudgetChars: DEFAULT_TASK_BUDGET_CHARS,
					},
					progress.onProgress,
				).catch((err) => ({ report: `Swarm failed: ${String(err)}`, state: null })));
			} finally {
				progress.finish();
			}
			ctx.ui.notify(report.slice(0, 4000), state && state.status === "failed" ? "error" : "info");
		},
	});

	pi.registerCommand("swarm-status", {
		description: "Show swarm runs. /swarm-status [runId]",
		handler: async (args, ctx) => {
			const runId = args.trim();
			if (!runId) {
				const runs = await listRuns(ctx.cwd);
				if (runs.length === 0) {
					ctx.ui.notify("No swarm runs yet.", "info");
					return;
				}
				const lines: string[] = [];
				for (const r of runs.slice(0, 10)) {
					const s = await loadState(ctx.cwd, r.runId);
					lines.push(
						s
							? `${s.runId}: ${s.status} — ${s.tasks.filter((t) => t.status === "merged").length}/${s.tasks.length} merged — ${s.goal.slice(0, 70)}`
							: `${r.runId}: (unreadable)`,
					);
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			const s = await loadState(ctx.cwd, runId);
			ctx.ui.notify(s ? finalReport(s, [], runDir(ctx.cwd, s.runId), "", paramsToRequest({ goal: s.goal })) : `No swarm run "${runId}".`, s ? "info" : "warning");
		},
	});

	pi.registerCommand("swarm-merge", {
		description: "Retry merging a swarm run's worktrees. /swarm-merge <runId>",
		handler: async (args, ctx) => {
			const runId = args.trim();
			if (!runId) {
				ctx.ui.notify("Usage: /swarm-merge <runId>", "warning");
				return;
			}
			const s = await loadState(ctx.cwd, runId);
			if (!s) {
				ctx.ui.notify(`No swarm run "${runId}".`, "warning");
				return;
			}
			for (const t of s.tasks) {
				if ((t.status === "completed" || t.status === "merge-conflict") && t.worktree) {
					const diff = await worktreeDiff(pi.exec, t.worktree).catch(() => null);
					t.filesChanged = diff?.files ?? [];
					if (t.status === "merge-conflict") t.status = "completed";
				}
			}
			const outcome = await mergeTasks(pi.exec, ctx.cwd, s.tasks, { keepWorktrees: false });
			s.mergeReport = outcome.report;
			const failed = s.tasks.filter((t) => t.status === "failed" || t.status === "merge-conflict");
			s.status = failed.length === 0 ? "done" : s.tasks.some((t) => t.status === "merged") ? "partial" : "failed";
			await saveState(ctx.cwd, s);
			ctx.ui.notify(`Swarm ${runId} merge: ${s.status}\n${outcome.report}`.slice(0, 3000), s.status === "failed" ? "error" : "info");
		},
	});

	pi.registerCommand("swarm-cleanup", {
		description: "Remove swarm worktrees. /swarm-cleanup <runId|all>",
		handler: async (args, ctx) => {
			const target = args.trim();
			if (!target) {
				ctx.ui.notify("Usage: /swarm-cleanup <runId|all>", "warning");
				return;
			}
			const ids = target === "all" ? (await listRuns(ctx.cwd)).map((r) => r.runId) : [target];
			const removed: string[] = [];
			for (const id of ids) {
				const s = await loadState(ctx.cwd, id);
				if (!s) continue;
				for (const t of s.tasks) {
					if (t.worktree) {
						await removeWorktree(pi.exec, ctx.cwd, t.worktree, t.branch);
						t.worktree = undefined;
					}
				}
				await saveState(ctx.cwd, s);
				removed.push(id);
			}
			await pi.exec("git", ["worktree", "prune"], { cwd: ctx.cwd, timeout: 30_000 }).catch(() => null);
			ctx.ui.notify(removed.length ? `Cleaned worktrees for: ${removed.join(", ")}` : "Nothing to clean.", "info");
		},
	});

	pi.on("session_shutdown", async () => {
		// Workers are detached `pi` processes; nothing to kill here (they finish on their own).
		// State on disk is the source of truth, so shutdown needs no action.
	});
}

// ---------------------------------------------------------------------------
// Interactive model picker (TUI) for the /swarm command wizard:
// models (and the remaining options) are chosen through prompts.
// ---------------------------------------------------------------------------

export interface ModelOption {
	value: string;
	label: string;
}

/** Models to offer: session scope when configured, otherwise the full catalogue. */
export function collectModelOptions(ctx: ExtensionCommandContext): ModelOption[] {
	const seen = new Set<string>();
	const out: ModelOption[] = [];
	const push = (provider: string, id: string, name?: string) => {
		const value = `${provider}/${id}`;
		if (!provider || !id || seen.has(value)) return;
		seen.add(value);
		out.push({ value, label: name && name !== id ? `${value} — ${name}` : value });
	};
	const scoped = (ctx.scopedModels ?? []) as readonly {
		model?: { provider?: string; id?: string; name?: string };
	}[];
	if (scoped.length > 0) {
		for (const entry of scoped) {
			if (entry.model?.provider && entry.model?.id) push(entry.model.provider, entry.model.id, entry.model.name);
		}
	} else {
		try {
			const available = ctx.modelRegistry.getAvailable() as Array<{
				provider?: string;
				id?: string;
				name?: string;
				type?: string;
			}>;
			for (const m of available) {
				if (m.type !== undefined && m.type !== "chat") continue;
				if (m.provider && m.id) push(m.provider, m.id, m.name);
			}
		} catch {
			/* catalogue unreadable — session default still offered below */
		}
	}
	if (ctx.model) push(ctx.model.provider, ctx.model.id);
	return out.sort((a, b) => a.value.localeCompare(b.value));
}

/**
 * Resolve worker/planner models: explicit flags win; otherwise prompt with a
 * TUI picker when UI is available, else inherit the session model.
 * Returns null when the user cancels a picker.
 */
export async function pickSwarmModels(
	ctx: ExtensionCommandContext,
	flags: { model?: string; plannerModel?: string },
): Promise<{ workerModel?: string; plannerModel?: string } | null> {
	if (flags.model && flags.plannerModel) return { workerModel: flags.model, plannerModel: flags.plannerModel };
	if (!ctx.hasUI) return { workerModel: flags.model, plannerModel: flags.plannerModel };

	const options = collectModelOptions(ctx);
	const sessionLabel = ctx.model ? `Session default (${ctx.model.provider}/${ctx.model.id})` : "Session default";

	let workerModel = flags.model;
	if (!workerModel) {
		const labels = [sessionLabel, ...options.map((o) => o.label)];
		const picked = await ctx.ui.select("Swarm worker model", labels);
		if (picked === undefined) return null;
		const idx = labels.indexOf(picked);
		workerModel = idx <= 0 ? undefined : options[idx - 1].value;
	}

	let plannerModel = flags.plannerModel;
	if (!plannerModel) {
		const workerLabel = workerModel ? `Same as workers (${workerModel})` : "Same as workers";
		const labels = [workerLabel, sessionLabel, ...options.map((o) => o.label)];
		const picked = await ctx.ui.select("Swarm planner model", labels);
		if (picked === undefined) return null;
		const idx = labels.indexOf(picked);
		plannerModel = idx <= 1 ? undefined : options[idx - 2].value;
		if (idx === 0) plannerModel = workerModel;
	}

	return { workerModel, plannerModel };
}

