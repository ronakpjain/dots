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
	type ExtensionContext,
	type ExtensionToolContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { buildBriefingHeader, buildTaskPrompt, FIXER_SUFFIX, workerSystemPrompt } from "./briefing.ts";
import { decomposeGoal, remapDependencies, resolveModel, type DecomposeCtx } from "./decompose.ts";
import {
	applyDependencyBaseline,
	createWorktrees,
	detectGit,
	readConventions,
	removeWorktree,
	repoMap,
	taskLogPath,
	worktreeDiff,
} from "./git.ts";
import { mergeTasks, verifyWorktree } from "./merge.ts";
import { initRunDir, listRuns, loadState, runDir, saveState } from "./state.ts";
import {
	DEFAULT_TASK_BUDGET_CHARS,
	DEFAULT_TIMEOUT_MINUTES,
	DEFAULT_WORKERS,
	findOwnershipConflicts,
	MAX_TASKS,
	MAX_TIMEOUT_MINUTES,
	MAX_WORKERS,
	normalizeTasks,
	newRunId,
	groupWaves,
	computeWaves,
	type SwarmDetails,
	type SwarmRole,
	type SwarmRunState,
	type SwarmTask,
	type SwarmTaskInput,
	type SwarmTaskStatus,
	type SwarmUsage,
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
	maxTasks: number;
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
		goal: state.goal,
		status: state.status,
		tasks: state.tasks.map((t) => ({
			id: t.id,
			role: t.role,
			title: t.title,
			status: t.status,
			wave: t.wave,
			summary: t.summary,
			report: t.report,
			filesChanged: t.filesChanged,
			error: t.error,
			usage: t.usage,
		})),
		mergeReport: state.mergeReport,
		runDir: runDir(state.cwd, state.runId),
		durationMs:
			state.finishedAt
				? state.finishedAt - state.createdAt
				: state.status === "done" || state.status === "failed" || state.status === "partial"
					? undefined
					: Date.now() - state.createdAt,
		usage: state.usage,
		verify: state.verify,
		workerModel: state.workerModel,
		plannerModel: state.plannerModel,
		maxWorkers: state.maxWorkers,
		review: state.review,
	};
}

const DONE_STATUSES = new Set<SwarmTaskStatus>(["completed", "merged", "reviewed"]);
const FAILED_STATUSES = new Set<SwarmTaskStatus>(["failed", "merge-conflict"]);

function isDoneStatus(status: SwarmTaskStatus): boolean {
	return DONE_STATUSES.has(status);
}

function addUsage(total: SwarmUsage, usage: SwarmUsage | undefined): void {
	if (!usage) return;
	total.input += usage.input;
	total.output += usage.output;
	total.cost += usage.cost;
	total.turns += usage.turns;
}

function aggregateUsage(tasks: SwarmTask[], extra?: SwarmUsage): SwarmUsage {
	const total: SwarmUsage = { input: 0, output: 0, cost: 0, turns: 0 };
	for (const t of tasks) addUsage(total, t.usage);
	addUsage(total, extra);
	return total;
}

function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
	return String(n);
}

function formatCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

function formatUsage(usage: SwarmUsage | undefined): string {
	if (!usage) return "";
	const tokens = usage.input + usage.output;
	return `${formatTokens(tokens)} tok · ${formatCost(usage.cost)}`;
}

function roleTag(role: SwarmRole): string {
	return role === "review" ? "rev" : role === "test" ? "test" : "impl";
}

function roleLabel(role: SwarmRole): string {
	return role === "review" ? "review" : role === "test" ? "test" : "implement";
}

function statusIcon(status: SwarmTaskStatus): string {
	if (status === "merged" || status === "completed" || status === "reviewed") return "✓";
	if (status === "failed" || status === "merge-conflict") return "✗";
	if (status === "running" || status === "verifying") return "•";
	if (status === "skipped") return "-";
	return "○";
}

function statusColor(status: string): "success" | "error" | "warning" | "accent" | "muted" {
	if (status === "done") return "success";
	if (status === "failed") return "error";
	if (status === "partial") return "warning";
	if (status === "running" || status === "merging" || status === "planning") return "accent";
	return "muted";
}

function taskColor(status: SwarmTaskStatus): "success" | "error" | "warning" | "accent" | "muted" {
	if (status === "merged" || status === "completed" || status === "reviewed") return "success";
	if (status === "failed" || status === "merge-conflict") return "error";
	if (status === "skipped") return "warning";
	if (status === "running" || status === "verifying") return "accent";
	return "muted";
}

function progressBar(theme: Pick<Theme, "fg">, done: number, total: number, width = 16): string {
	const filled = total > 0 ? Math.min(width, Math.round((done / total) * width)) : 0;
	return `${theme.fg("success", "█".repeat(filled))}${theme.fg("muted", "░".repeat(width - filled))}`;
}

function countsLine(tasks: SwarmDetails["tasks"]): string {
	const running = tasks.filter((t) => t.status === "running" || t.status === "verifying").length;
	const failed = tasks.filter((t) => FAILED_STATUSES.has(t.status)).length;
	const done = tasks.filter((t) => isDoneStatus(t.status)).length;
	const skipped = tasks.filter((t) => t.status === "skipped").length;
	const pending = tasks.length - running - failed - done - skipped;
	const parts: string[] = [];
	if (running) parts.push(`${running} running`);
	if (pending) parts.push(`${pending} queued`);
	if (failed) parts.push(`${failed} failed`);
	if (skipped) parts.push(`${skipped} skipped`);
	return parts.join(" · ");
}

/** All transitive dependencies of a task, in wave then id order. */
function dependencyClosure(task: SwarmTask, byId: Map<string, SwarmTask>): SwarmTask[] {
	const seen = new Map<string, SwarmTask>();
	const visit = (t: SwarmTask) => {
		for (const id of t.dependsOn ?? []) {
			const dep = byId.get(id);
			if (!dep || seen.has(dep.id)) continue;
			seen.set(dep.id, dep);
			visit(dep);
		}
	};
	visit(task);
	return [...seen.values()].sort((a, b) => a.wave - b.wave || a.id.localeCompare(b.id));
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
	if (mins < 60) return `${mins}m${String(secs % 60).padStart(2, "0")}s`;
	const hours = Math.floor(mins / 60);
	return `${hours}h${String(mins % 60).padStart(2, "0")}m`;
}

function formatAge(ms: number): string {
	const mins = Math.max(0, Math.floor(ms / 60_000));
	if (mins < 1) return "just now";
	if (mins < 60) return `${mins}m ago`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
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

	const taskRank = (status: SwarmTaskStatus): number =>
		status === "running" || status === "verifying" ? 0 : FAILED_STATUSES.has(status) ? 1 : status === "planned" || status === "pending" ? 2 : 3;

	const render = () => {
		renderTimer = undefined;
		if (finished) return;
		lastRender = Date.now();
		const elapsed = formatElapsed(Date.now() - startedAt);
		const tasks = details?.tasks ?? [];
		const done = tasks.filter((t) => isDoneStatus(t.status)).length;
		const status = details?.status ?? "planning";
		const counts = tasks.length > 0 ? ` · ${done}/${tasks.length} done` : "";
		ctx.ui.setStatus(key, `swarm ${status}${counts} · ${elapsed}`);

		// Prefer showing live work, then failures, then queued work. With 50 tasks
		// the widget stays readable instead of printing the first eight forever.
		const visible = [...tasks].sort((a, b) => taskRank(a.status) - taskRank(b.status) || a.wave - b.wave || a.id.localeCompare(b.id)).slice(0, 8);
		const hidden = tasks.length - visible.length;
		const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
		const spinner = status === "done" ? "✓" : status === "partial" ? "•" : status === "failed" ? "✗" : frames[Math.floor(Date.now() / 250) % frames.length];

		ctx.ui.setWidget(key, (_tui, theme) => {
			const bar = progressBar(theme, done, tasks.length, 14);
			const countsText = countsLine(tasks);
			const model = details?.workerModel ? ` · ${details.workerModel}` : "";
			const workerCap = details?.maxWorkers ? ` · ${details.maxWorkers} workers` : "";
			const lines = [
				`${theme.fg("accent", "◢ swarm")} ${theme.fg("muted", details?.runId ?? "planning")}  ${theme.fg(statusColor(status), status.toUpperCase())}  ${bar}${tasks.length ? theme.fg("muted", ` ${done}/${tasks.length}`) : ""}`,
				theme.fg("dim", `goal  ${goal.slice(0, 110)}`),
				theme.fg("dim", `${elapsed}${countsText ? ` · ${countsText}` : " · starting"}${workerCap}${model}`),
				`${theme.fg(statusColor(status), spinner)} ${theme.fg("muted", lastEvent.slice(0, 120))}`,
			];
			for (const t of visible) {
				const role = theme.fg("dim", `[${roleTag(t.role)}]`);
				let line = `${theme.fg(taskColor(t.status), statusIcon(t.status))} ${role} ${theme.fg("accent", t.id)} ${t.title.slice(0, 56)}`;
				if (FAILED_STATUSES.has(t.status) && t.error) line += ` ${theme.fg("error", t.error.slice(0, 64))}`;
				else if (t.summary) line += ` ${theme.fg("dim", t.summary.slice(0, 64))}`;
				lines.push(line);
			}
			if (hidden > 0) lines.push(theme.fg("dim", `… ${hidden} more task(s)`));
			if (details?.runDir) lines.push(theme.fg("dim", `logs  ${details.runDir}`));
			return new Text(lines.join("\n"), 0, 0);
		});
	};

	const schedule = () => {
		if (renderTimer || finished) return;
		const wait = Math.max(0, 100 - (Date.now() - lastRender));
		renderTimer = setTimeout(render, wait);
	};

	// Keep the spinner and elapsed clock moving even while workers think.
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
		maxWorkers: req.maxWorkers,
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
		state.finishedAt = Date.now();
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
	state.plannerModel = planner?.canonical ?? (dctx.model ? `${dctx.model.provider}/${dctx.model.id}` : undefined);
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
		tasks = normalizeTasks(req.tasks.slice(0, req.maxTasks));
		notes.push(`${tasks.length} caller-supplied tasks (no planner pass)`);
	} else {
		const repoContext = `${map.slice(0, 4000)}\n\n${conventions.slice(0, 1500)}`;
		const { tasks: inputs, fallback, rawReply } = await decomposeGoal(dctx, req.goal, repoContext, planner?.model, req.maxTasks);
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
	state.workerModel = dispatchModel;
	state.maxWorkers = concurrency;

	if (req.dryRun) {
		state.status = "done";
		state.finishedAt = Date.now();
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
			state.finishedAt = Date.now();
			await saveState(dctx.cwd, state);
			return { report: `Swarm ${runId} failed during worktree setup: ${String(err)}`, state, isError: true };
		}
		await saveState(dctx.cwd, state);
	}

	// -- waves ----------------------------------------------------------------
	const timeoutMs = Math.max(1, Math.min(req.timeoutMinutes, MAX_TIMEOUT_MINUTES)) * 60_000;
	const byId = new Map(tasks.map((t) => [t.id, t]));

	for (const wave of waves) {
		const completedSoFar = tasks
			.filter((t) => isDoneStatus(t.status))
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
			const progress = (msg: string) =>
				onProgress?.({ content: [{ type: "text", text: `[${runId}] ${msg}` }], details: toDetails(state) });

			// Dependencies gate the task. Skip rather than spawn work against
			// missing/failed prerequisites.
			const deps = dependencyClosure(task, byId);
			const blocked = deps.find((d) => !isDoneStatus(d.status));
			if (blocked) {
				task.status = "skipped";
				task.error = `dependency ${blocked.id} ${blocked.status}`;
				if (!req.keepWorktrees && task.worktree) {
					await removeWorktree(pi.exec, dctx.cwd, task.worktree, task.branch);
					task.worktree = undefined;
					task.branch = undefined;
				}
				await saveState(dctx.cwd, state);
				emit(state);
				return;
			}

			// Test/review legs must see the code their dependencies produced.
			// Apply their patches as a synthetic baseline commit so this task's own
			// diff (and merge) contains only its changes.
			if (worktreesUsed && task.worktree && deps.some((d) => d.worktree)) {
				task.status = "running";
				await saveState(dctx.cwd, state);
				try {
					const applied = await applyDependencyBaseline(pi.exec, task.worktree, deps, progress);
					if (applied.length > 0) progress(`baseline from ${applied.join(", ")} applied`);
				} catch (err) {
					task.status = "failed";
					task.error = `dependency baseline failed: ${String(err).slice(0, 400)}`;
					await saveState(dctx.cwd, state);
					emit(state);
					return;
				}
			}

			task.status = "running";
			await saveState(dctx.cwd, state);
			const taskCwd = task.worktree ?? dctx.cwd;
			const prompt = buildTaskPrompt(task, header);

			let res = await runWorker({
				taskId: task.id,
				taskTitle: task.title,
				prompt,
				cwd: taskCwd,
				systemPrompt: workerSystemPrompt(task.role),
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

			// Verify (worktree runs only) + one fixer retry. Review legs are read-only.
			if (res.status === "completed" && task.role !== "review" && task.worktree && req.verify) {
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
						systemPrompt: workerSystemPrompt(task.role),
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
				if (task.role === "review") task.report = digestOutput(res.output, 8000);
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
				t.status = t.role === "review" ? "reviewed" : "merged";
				t.filesChanged = t.role === "review" ? [] : (t.files ?? []);
			}
		}
		state.mergeReport = "no worktrees — workers edited the shared tree directly; review with git status/diff";
	}

	// -- optional reviewer ------------------------------------------------------
	let reviewSection = "";
	let reviewerUsage: SwarmUsage | undefined;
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
				reviewSection = `## Reviewer verdict\n${digestOutput(review.output, 3000)}`;
				reviewerUsage = review.usage;
			}
		}
	}

	// Collect role-based review legs plus the optional reviewer pass.
	// Keep the report-facing digest tight: verdict + critical/warning findings.
	const roleReviews = tasks
		.filter((t) => t.role === "review" && t.report)
		.map((t) => `### ${t.id} — ${t.title}\n${digestReview(t.report!)}`)
		.join("\n\n");
	state.review = [roleReviews, reviewSection ? digestReview(reviewSection, 1200) : ""].filter(Boolean).join("\n\n") || undefined;

	const failed = tasks.filter((t) => FAILED_STATUSES.has(t.status) || t.status === "skipped");
	const done = tasks.filter((t) => isDoneStatus(t.status));
	state.status = failed.length === 0 ? "done" : done.length > 0 ? "partial" : "failed";
	state.finishedAt = Date.now();
	state.usage = aggregateUsage(tasks, reviewerUsage);
	await saveState(dctx.cwd, state);

	try {
		pi.appendEntry("swarm-run", {
			runId,
			goal: req.goal.slice(0, 500),
			status: state.status,
			tasks: tasks.map((t) => `${t.id}:${t.role}:${t.status}`).join(","),
		});
	} catch {
		/* session persistence is best-effort */
	}

	return { report: finalReport(state, notes, dir), state, isError: state.status === "failed" };
}

function reportLine(state: SwarmRunState): string {
	if (state.tasks.length === 0) return `Swarm ${state.runId}: ${state.status}…`;
	const done = state.tasks.filter((t) => isDoneStatus(t.status)).length;
	return `Swarm ${state.runId}: ${done}/${state.tasks.length} tasks done (status: ${state.status})`;
}

function planReport(state: SwarmRunState, waves: SwarmTask[][], notes: string[], dir: string): string {
	const roleCounts = (["implement", "test", "review"] as SwarmRole[])
		.map((role) => ({ role, count: state.tasks.filter((t) => t.role === role).length }))
		.filter((r) => r.count > 0)
		.map((r) => `${r.count} ${roleTag(r.role)}`)
		.join(" · ");
	const waveLines = waves.map((wave, i) =>
		[
			`wave ${i} · ${wave.length} task(s)${wave.length > 1 ? " (parallel)" : ""}`,
			...wave.map((t) => {
				const deps = t.dependsOn?.length ? ` ← ${t.dependsOn.join(", ")}` : "";
				const files = t.files?.length
					? ` · ${t.files.slice(0, 3).join(", ")}${t.files.length > 3 ? "…" : ""}`
					: "";
				return `  ${statusIcon(t.status)} ${t.id} [${roleTag(t.role)}] ${t.title}${deps}${files}`;
			}),
		].join("\n"),
	);
	return [
		`◢ Swarm ${state.runId} — DRY RUN (no workers spawned)`,
		`Goal: ${state.goal}`,
		`Plan: ${state.tasks.length} task(s) in ${waves.length} wave(s)${roleCounts ? ` · ${roleCounts}` : ""}`,
		`Mode: ${state.worktreesUsed ? `worktrees from ${state.baseBranch}@${state.baseCommit?.slice(0, 8)}` : "shared tree"}${state.maxWorkers ? ` · up to ${state.maxWorkers} workers` : ""}${state.verify ? ` · verify \`${state.verify}\`` : ""}`,
		``,
		...waveLines,
		notes.length ? `\nNotes:\n- ${notes.join("\n- ")}` : "",
		`\nRun dir: ${dir}`,
	].filter(Boolean).join("\n");
}

/** Compact a review report to its verdict plus critical/warning findings. */
function digestReview(text: string, budget = 1200): string {
	const section = (name: string) =>
		new RegExp(`## ${name}\\s*\\n([\\s\\S]*?)(?=\\n## |$)`, "i").exec(text)?.[1]?.trim() ?? "";
	const findings = section("Findings")
		.split("\n")
		.filter((line) => /\[(critical|warning)\]/i.test(line))
		.join("\n");
	const verdict = section("Verdict");
	const compact = [verdict, findings].filter(Boolean).join("\n\n") || text.trim();
	if (compact.length <= budget) return compact;
	return `${compact.slice(0, budget)}\n…[review truncated — full report in state.json/logs]`;
}

/** Apply digestReview per review section, including runs stored before digesting. */
function compactReviewSections(text: string, budget = 900): string {
	return text
		.split(/\n(?=### )/)
		.map((part) => {
			const header = /^### (.*)\n/.exec(part);
			if (!header) return digestReview(part, budget);
			return `### ${header[1]}\n${digestReview(part.slice(header[0].length), budget)}`;
		})
		.join("\n\n");
}

function finalReport(state: SwarmRunState, notes: string[], dir: string): string {
	const total = state.tasks.length;
	const done = state.tasks.filter((t) => isDoneStatus(t.status));
	const merged = state.tasks.filter((t) => t.status === "merged");
	const reviewed = state.tasks.filter((t) => t.status === "reviewed");
	const problems = state.tasks.filter((t) => FAILED_STATUSES.has(t.status) || t.status === "skipped");
	const duration = state.finishedAt ? formatElapsed(state.finishedAt - state.createdAt) : undefined;
	const usage = formatUsage(state.usage);

	const taskLine = (t: SwarmTask): string => {
		const extra =
			t.status === "merged" || t.status === "completed" || t.status === "reviewed"
				? ` — ${t.summary ?? ""}${t.filesChanged?.length ? ` (${t.filesChanged.length} files)` : ""}`
				: t.status === "failed"
					? ` — FAILED: ${(t.error ?? "").slice(0, 200)}`
					: t.status === "merge-conflict"
						? ` — CONFLICT (worktree kept)${t.error ? `: ${t.error.slice(0, 160)}` : ""}`
						: t.status === "skipped"
							? ` — SKIPPED: ${(t.error ?? "").slice(0, 160)}`
							: ` — ${t.status}`;
		return `${statusIcon(t.status)} ${t.id} [${roleTag(t.role)}] ${t.title}${extra}`;
	};

	// Keep large runs readable: full list for normal swarms, problems + a
	// sample of completed work for 50-task fan-outs.
	const listed = total <= 16 ? state.tasks : [...problems, ...done.filter((t) => t.status === "merged").slice(0, 8)];

	const resultBits = [
		`${done.length}/${total} done`,
		merged.length ? `${merged.length} merged` : "",
		reviewed.length ? `${reviewed.length} reviewed` : "",
		problems.length ? `${problems.length} failed/skipped` : "",
		duration,
		usage,
	].filter(Boolean);

	const modeBits = [
		state.worktreesUsed
			? `worktrees from ${state.baseBranch}@${state.baseCommit?.slice(0, 8)}`
			: "shared tree",
		state.maxWorkers ? `up to ${state.maxWorkers} workers` : "",
		state.workerModel,
		state.verify ? `verify \`${state.verify}\`` : "",
	].filter(Boolean);

	return [
		`◢ Swarm ${state.runId} — ${state.status.toUpperCase()}`,
		`Goal: ${state.goal}`,
		`Mode: ${modeBits.join(" · ")}`,
		`Result: ${resultBits.join(" · ")}`,
		``,
		`Tasks:`,
		...listed.map(taskLine),
		total > listed.length ? `  … ${total - listed.length} more task(s) — see state.json` : "",
		``,
		`Merge:\n${state.mergeReport ?? "(none)"}`,
		state.review ? `\nReviews:\n${compactReviewSections(state.review)}` : "",
		notes.length ? `\nNotes:\n- ${notes.join("\n- ")}` : "",
		`\nLogs: ${dir}/logs/ · state: ${dir}/state.json`,
		state.status !== "done"
			? `Next: /swarm-merge ${state.runId} to retry the merge, /swarm-cleanup ${state.runId} to remove worktrees`
			: `Cleanup: /swarm-cleanup ${state.runId}`,
	].filter(Boolean).join("\n");
}

async function formatRunList(cwd: string, runs: Array<{ runId: string; mtime: number }>): Promise<string> {
	const lines = [`Recent swarm runs in ${cwd}:`];
	for (const r of runs.slice(0, 12)) {
		const s = await loadState(cwd, r.runId);
		if (!s) {
			lines.push(`? ${r.runId}  unreadable state`);
			continue;
		}
		const done = s.tasks.filter((t) => isDoneStatus(t.status)).length;
		const problems = s.tasks.filter((t) => FAILED_STATUSES.has(t.status) || t.status === "skipped").length;
		const icon = s.status === "done" ? "✓" : s.status === "partial" ? "•" : s.status === "failed" ? "✗" : "…";
		const usage = formatUsage(s.usage);
		const bits = [
			`${done}/${s.tasks.length} done`,
			problems ? `${problems} failed` : "",
			usage,
			formatAge(Date.now() - s.createdAt),
			s.goal.slice(0, 64),
		].filter(Boolean);
		lines.push(`${icon} ${s.runId}  ${s.status.toUpperCase().padEnd(7)}  ${bits.join(" · ")}`);
	}
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Tool + command schemas
// ---------------------------------------------------------------------------

const SwarmTaskSchema = Type.Object({
	title: Type.String({ description: "Short task title" }),
	detail: Type.String({ description: "Full implementation brief: exact files, functions, done criteria" }),
	role: Type.Optional(
		Type.Union([Type.Literal("implement"), Type.Literal("test"), Type.Literal("review")], {
			description: "Leg type: implement writes code, test writes/runs tests, review is read-only. Default: implement",
		}),
	),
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
	maxWorkers: Type.Optional(Type.Number({ description: "Max parallel workers, 1-50. Default: 8" })),
	maxTasks: Type.Optional(Type.Number({ description: "Max planned tasks for large fan-outs, 1-50. Default: 12" })),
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
	maxTasks?: number;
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
		maxTasks: Math.max(1, Math.min(params.maxTasks ?? 12, MAX_TASKS)),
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
	// Swarm mode is an explicit opt-in: the heavy tools, 50-way fan-out, and
	// multi-leg (implement/test/review) planning are only active when enabled.
	const SWARM_TOOL_NAMES = ["swarm", "swarm_status", "swarm_merge", "swarm_cleanup"];
	let swarmModeEnabled = false;

	const disabledResult = () => ({
		content: [{ type: "text" as const, text: "Swarm mode is off. Enable it with /swarm-mode on." }],
		details: {},
		isError: true,
	});

	const applySwarmMode = (
		enabled: boolean,
		ctx: ExtensionContext,
		opts: { persist?: boolean; notify?: boolean } = {},
	) => {
		swarmModeEnabled = enabled;
		const base = pi.getActiveTools().filter((name) => !SWARM_TOOL_NAMES.includes(name));
		pi.setActiveTools(enabled ? [...base, ...SWARM_TOOL_NAMES] : base);
		ctx.ui.setStatus("swarm-mode", enabled ? "◢ swarm mode" : undefined);
		if (opts.persist !== false) pi.appendEntry("swarm-mode", { enabled });
		if (opts.notify) {
			ctx.ui.notify(
				enabled
					? "Swarm mode enabled — /swarm and the swarm tools are available."
					: "Swarm mode disabled — swarm tools hidden.",
				"info",
			);
		}
	};

	pi.registerFlag("swarm", {
		description: "Start with swarm mode enabled",
		type: "boolean",
		default: false,
	});

	pi.registerCommand("swarm-mode", {
		description: "Toggle swarm mode. /swarm-mode [on|off]",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg && arg !== "on" && arg !== "off" && arg !== "toggle") {
				ctx.ui.notify("Usage: /swarm-mode [on|off|toggle]", "warning");
				return;
			}
			const next = arg === "on" ? true : arg === "off" ? false : !swarmModeEnabled;
			applySwarmMode(next, ctx, { notify: true });
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		let enabled = pi.getFlag("swarm") === true;
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === "swarm-mode") {
				enabled = Boolean((entry.data as { enabled?: boolean } | undefined)?.enabled);
			}
		}
		applySwarmMode(enabled, ctx, { persist: false });
	});

	pi.registerTool({
		name: "swarm",
		label: "Swarm",
		description: [
			"Run a goal as a parallel swarm: decompose into tasks, fan out to isolated subagents (one git worktree each), verify, and merge back.",
			"Requires swarm mode: enable it with /swarm-mode on (or start pi with --swarm).",
			"Supports up to 50 parallel workers/tasks and heterogeneous legs: implement (writes code), test (writes/runs tests against dependency changes), and review (read-only audit).",
			"Use swarm when a task splits into 2+ independent pieces (multi-file features, parallel refactors, test+impl, docs+code).",
			"Do NOT use for single-file tweaks or strictly sequential work — the orchestration overhead is not worth it.",
			"Returns a digest only (full worker logs stay on disk) to protect main-context tokens.",
		].join(" "),
		parameters: SwarmParams,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			void toolCallId;
			if (!swarmModeEnabled) return disabledResult();
			if (!params.goal?.trim()) {
				return {
					content: [{ type: "text", text: "swarm needs a non-empty goal." }],
					details: { runId: "none", goal: "", status: "failed", tasks: [], isError: true } satisfies SwarmDetails,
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
			let text = `${theme.fg("toolTitle", theme.bold("◢ swarm"))} ${theme.fg("accent", String(args.goal ?? "").slice(0, 90))}`;
			const flags: string[] = [];
			if (args.tasks?.length) flags.push(`${args.tasks.length} tasks`);
			if (args.maxTasks) flags.push(`max ${args.maxTasks} tasks`);
			if (args.maxWorkers) flags.push(`${args.maxWorkers} workers`);
			if (args.workerModel) flags.push(`workers: ${args.workerModel}`);
			if (args.plannerModel) flags.push(`planner: ${args.plannerModel}`);
			if (args.sequential) flags.push("sequential");
			if (args.useWorktrees === false) flags.push("no-worktree");
			if (args.dryRun) flags.push("dry-run");
			if (args.verify) flags.push(`verify: ${args.verify}`);
			if (args.review) flags.push("reviewer");
			if (flags.length) text += `\n${theme.fg("muted", flags.join(" · "))}`;
			return new Text(text, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const details = result.details as SwarmDetails | undefined;
			if (!details || !details.tasks || details.tasks.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}
			const mdTheme = getMarkdownTheme();
			const total = details.tasks.length;
			const done = details.tasks.filter((t) => isDoneStatus(t.status)).length;
			const problems = details.tasks.filter((t) => FAILED_STATUSES.has(t.status) || t.status === "skipped").length;
			const duration = details.durationMs ? formatElapsed(details.durationMs) : "";
			const usage = formatUsage(details.usage);
			const statusText = theme.fg(statusColor(details.status), details.status.toUpperCase());
			const header = `${theme.fg("toolTitle", theme.bold("◢ swarm"))} ${theme.fg("accent", details.runId)}  ${statusText}  ${progressBar(theme, done, total, 12)} ${theme.fg("muted", `${done}/${total}`)}${duration ? theme.fg("dim", ` · ${duration}`) : ""}${usage ? theme.fg("dim", ` · ${usage}`) : ""}`;

			if (!expanded) {
				const lines = [header];
				if (details.goal) lines.push(theme.fg("dim", details.goal.slice(0, 110)));
				const counts = countsLine(details.tasks);
				if (counts) lines.push(theme.fg("muted", counts));
				// Keep collapsed output compact on 50-task runs: live/failed first.
				const rank = (t: SwarmDetails["tasks"][number]) =>
					t.status === "running" || t.status === "verifying" ? 0 : FAILED_STATUSES.has(t.status) ? 1 : isDoneStatus(t.status) ? 3 : 2;
				const shown = [...details.tasks].sort((a, b) => rank(a) - rank(b) || a.wave - b.wave).slice(0, 6);
				for (const t of shown) {
					let line = `${theme.fg(taskColor(t.status), statusIcon(t.status))} ${theme.fg("dim", `[${roleTag(t.role)}]`)} ${theme.fg("accent", t.id)} ${t.title.slice(0, 68)}`;
					if (FAILED_STATUSES.has(t.status) && t.error) line += ` ${theme.fg("error", t.error.slice(0, 90))}`;
					else if (t.summary) line += ` ${theme.fg("dim", t.summary.slice(0, 90))}`;
					lines.push(line);
				}
				if (total > shown.length) lines.push(theme.fg("dim", `… ${total - shown.length} more task(s)${problems ? ` · ${problems} failed` : ""}`));
				if (details.mergeReport) lines.push(theme.fg("dim", details.mergeReport.split("\n")[0]));
				return new Text(lines.join("\n"), 0, 0);
			}

			const c = new Container();
			c.addChild(new Text(header, 0, 0));
			if (details.goal) c.addChild(new Text(theme.fg("dim", `goal  ${details.goal}`), 0, 0));
			const modeBits = [
				details.maxWorkers ? `up to ${details.maxWorkers} workers` : "",
				details.workerModel,
				details.verify ? `verify \`${details.verify}\`` : "",
			].filter(Boolean);
			if (modeBits.length) c.addChild(new Text(theme.fg("muted", modeBits.join(" · ")), 0, 0));

			const byWave = new Map<number, SwarmDetails["tasks"]>();
			for (const t of details.tasks) {
				const list = byWave.get(t.wave) ?? [];
				list.push(t);
				byWave.set(t.wave, list);
			}
			for (const wave of [...byWave.keys()].sort((a, b) => a - b)) {
				c.addChild(new Spacer(1));
				c.addChild(new Text(theme.fg("muted", `wave ${wave} · ${byWave.get(wave)!.length} task(s)`), 0, 0));
				for (const t of byWave.get(wave)!) {
					let line = `${theme.fg(taskColor(t.status), statusIcon(t.status))} ${theme.fg("accent", t.id)} ${theme.fg("dim", `[${roleTag(t.role)}]`)} ${t.title}`;
					if (t.summary) line += `\n  ${theme.fg("dim", t.summary)}`;
					if (t.filesChanged?.length) line += `\n  ${theme.fg("muted", `files: ${t.filesChanged.join(", ").slice(0, 300)}`)}`;
					if (t.error) line += `\n  ${theme.fg("error", t.error.slice(0, 500))}`;
					if (t.usage) line += `\n  ${theme.fg("dim", formatUsage(t.usage))}`;
					c.addChild(new Text(line, 0, 0));
				}
			}
			if (details.mergeReport) {
				c.addChild(new Spacer(1));
				c.addChild(new Markdown(`**Merge**\n${details.mergeReport}`, 0, 0, mdTheme));
			}
			if (details.review) {
				c.addChild(new Spacer(1));
				c.addChild(new Markdown(`**Review legs**\n${details.review}`, 0, 0, mdTheme));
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
			if (!swarmModeEnabled) return disabledResult();
			if (!params.runId) {
				const runs = await listRuns(ctx.cwd);
				if (runs.length === 0) return { content: [{ type: "text", text: "No swarm runs yet." }], details: { runs: [] } };
				const text = await formatRunList(ctx.cwd, runs);
				return { content: [{ type: "text", text }], details: { runs: text.split("\n") } };
			}
			const s = await loadState(ctx.cwd, params.runId);
			if (!s) {
				return { content: [{ type: "text", text: `No swarm run "${params.runId}".` }], details: {}, isError: true };
			}
			return { content: [{ type: "text", text: finalReport(s, [], runDir(ctx.cwd, s.runId)) }], details: toDetails(s) };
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
			if (!swarmModeEnabled) return disabledResult();
			const s = await loadState(ctx.cwd, params.runId);
			if (!s) {
				return { content: [{ type: "text", text: `No swarm run "${params.runId}".` }], details: {}, isError: true };
			}
			// Re-check diffs so merge reflects current worktree contents.
			for (const t of s.tasks) {
				if (t.role !== "review" && (t.status === "completed" || t.status === "merge-conflict") && t.worktree) {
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
			const failed = s.tasks.filter((t) => FAILED_STATUSES.has(t.status) || t.status === "skipped");
			const done = s.tasks.filter((t) => isDoneStatus(t.status));
			s.status = failed.length === 0 ? "done" : done.length > 0 ? "partial" : "failed";
			s.finishedAt = Date.now();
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
			if (!swarmModeEnabled) return disabledResult();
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
		description: "Fan out a goal to parallel subagents in git worktrees. Requires /swarm-mode on. Interactive wizard: /swarm <goal>.",
		handler: async (args, ctx) => {
			if (!swarmModeEnabled) {
				ctx.ui.notify("Swarm mode is off. Run /swarm-mode on first.", "warning");
				return;
			}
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
			const workerCount = await ctx.ui.select("Max parallel workers", [
				"8 (recommended)",
				"4",
				"12",
				"16",
				"24",
				"32",
				"50",
				"1 (sequential)",
			]);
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
			const maxTasks = Math.min(MAX_TASKS, Math.max(12, maxWorkers));
			const summary = [
				`Goal: ${goal}`,
				`Workers: ${maxWorkers}${maxWorkers === 1 ? " (sequential)" : ""} · up to ${maxTasks} tasks`,
				`Models: ${picked.workerModel ?? "session default"} / planner ${picked.plannerModel ?? "session default"}`,
				`Legs: planner picks implement, test, and review tasks`,
				`Verify: ${verifyInput.trim() || "none"} · Reviewer pass: ${review ? "yes" : "no"}`,
			].join("\n");
			const start = await ctx.ui.confirm("Start swarm?", summary);
			if (!start) {
				ctx.ui.notify("Swarm cancelled.", "info");
				return;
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
						maxTasks,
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
			if (!swarmModeEnabled) {
				ctx.ui.notify("Swarm mode is off. Run /swarm-mode on first.", "warning");
				return;
			}
			const runId = args.trim();
			if (!runId) {
				const runs = await listRuns(ctx.cwd);
				if (runs.length === 0) {
					ctx.ui.notify("No swarm runs yet.", "info");
					return;
				}
				ctx.ui.notify(await formatRunList(ctx.cwd, runs), "info");
				return;
			}
			const s = await loadState(ctx.cwd, runId);
			ctx.ui.notify(s ? finalReport(s, [], runDir(ctx.cwd, s.runId)) : `No swarm run "${runId}".`, s ? "info" : "warning");
		},
	});

	pi.registerCommand("swarm-merge", {
		description: "Retry merging a swarm run's worktrees. /swarm-merge <runId>",
		handler: async (args, ctx) => {
			if (!swarmModeEnabled) {
				ctx.ui.notify("Swarm mode is off. Run /swarm-mode on first.", "warning");
				return;
			}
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
				if (t.role !== "review" && (t.status === "completed" || t.status === "merge-conflict") && t.worktree) {
					const diff = await worktreeDiff(pi.exec, t.worktree).catch(() => null);
					t.filesChanged = diff?.files ?? [];
					if (t.status === "merge-conflict") t.status = "completed";
				}
			}
			const outcome = await mergeTasks(pi.exec, ctx.cwd, s.tasks, { keepWorktrees: false });
			s.mergeReport = outcome.report;
			const failed = s.tasks.filter((t) => FAILED_STATUSES.has(t.status) || t.status === "skipped");
			const done = s.tasks.filter((t) => isDoneStatus(t.status));
			s.status = failed.length === 0 ? "done" : done.length > 0 ? "partial" : "failed";
			s.finishedAt = Date.now();
			await saveState(ctx.cwd, s);
			ctx.ui.notify(`Swarm ${runId} merge: ${s.status}\n${outcome.report}`.slice(0, 3000), s.status === "failed" ? "error" : "info");
		},
	});

	pi.registerCommand("swarm-cleanup", {
		description: "Remove swarm worktrees. /swarm-cleanup <runId|all>",
		handler: async (args, ctx) => {
			if (!swarmModeEnabled) {
				ctx.ui.notify("Swarm mode is off. Run /swarm-mode on first.", "warning");
				return;
			}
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

