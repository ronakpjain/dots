/** Shared swarm-mode types and limits. */

export const SWARM_DIR_NAME = "swarm";
export const MAX_WORKERS = 50;
export const MAX_TASKS = 50;
export const DEFAULT_WORKERS = 8;
export const DEFAULT_TIMEOUT_MINUTES = 15;
export const MAX_TIMEOUT_MINUTES = 60;
export const DEFAULT_TASK_BUDGET_CHARS = 12_000;
export const VERIFY_TIMEOUT_MS = 5 * 60 * 1000;

export type SwarmRole = "implement" | "test" | "review";

export interface SwarmUsage {
	input: number;
	output: number;
	cost: number;
	turns: number;
}

export type SwarmTaskStatus =
	| "pending"
	| "planned"
	| "running"
	| "verifying"
	| "failed"
	| "completed"
	| "merged"
	| "merge-conflict"
	| "reviewed"
	| "skipped";

export interface SwarmTaskInput {
	title: string;
	detail: string;
	role?: SwarmRole;
	files?: string[];
	dependsOn?: string[];
	acceptance?: string;
}

export interface SwarmTask extends SwarmTaskInput {
	id: string;
	role: SwarmRole;
	status: SwarmTaskStatus;
	wave: number;
	worktree?: string;
	branch?: string;
	summary?: string;
	report?: string;
	filesChanged?: string[];
	verifyOutput?: string;
	retried?: boolean;
	usage?: SwarmUsage;
	error?: string;
}

export interface SwarmRunState {
	runId: string;
	goal: string;
	status: "planning" | "running" | "merging" | "done" | "failed" | "partial";
	createdAt: number;
	finishedAt?: number;
	cwd: string;
	gitRoot?: string;
	baseBranch?: string;
	baseCommit?: string;
	worktreesUsed: boolean;
	verify?: string;
	workerModel?: string;
	plannerModel?: string;
	maxWorkers?: number;
	tasks: SwarmTask[];
	mergeReport?: string;
	usage?: SwarmUsage;
	review?: string;
}

export interface SwarmDetails {
	runId: string;
	goal: string;
	status: string;
	tasks: Array<{
		id: string;
		role: SwarmRole;
		title: string;
		status: SwarmTaskStatus;
		wave: number;
		summary?: string;
		report?: string;
		filesChanged?: string[];
		error?: string;
		usage?: SwarmUsage;
	}>;
	mergeReport?: string;
	runDir?: string;
	durationMs?: number;
	usage?: SwarmUsage;
	verify?: string;
	workerModel?: string;
	plannerModel?: string;
	maxWorkers?: number;
	review?: string;
	isError?: boolean;
}

export function slugify(text: string): string {
	const slug = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return slug || "task";
}

/** Generate a short sortable run id. */
export function newRunId(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(
		now.getMinutes(),
	)}${pad(now.getSeconds())}`;
	const rand = Math.random().toString(36).slice(2, 7);
	return `${stamp}-${rand}`;
}

/** Kahn's algorithm: assign each task id a wave number. Throws on cycles. */
export function computeWaves(tasks: SwarmTask[]): void {
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const depth = new Map<string, number>();
	const visiting = new Set<string>();

	const visit = (id: string): number => {
		const cached = depth.get(id);
		if (cached !== undefined) return cached;
		if (visiting.has(id)) throw new Error(`Circular dependency involving task "${id}"`);
		visiting.add(id);
		const task = byId.get(id);
		let wave = 0;
		if (task?.dependsOn) {
			for (const dep of task.dependsOn) {
				if (!byId.has(dep)) continue;
				wave = Math.max(wave, visit(dep) + 1);
			}
		}
		visiting.delete(id);
		depth.set(id, wave);
		return wave;
	};

	for (const t of tasks) t.wave = visit(t.id);
}

/** Group task ids by wave, sorted ascending. */
export function groupWaves(tasks: SwarmTask[]): SwarmTask[][] {
	computeWaves(tasks);
	const waves = new Map<number, SwarmTask[]>();
	for (const t of tasks) {
		const list = waves.get(t.wave) ?? [];
		list.push(t);
		waves.set(t.wave, list);
	}
	return [...waves.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list);
}

/** Normalize LLM- or user-supplied task inputs into full tasks with stable ids. */
export function normalizeTasks(inputs: SwarmTaskInput[]): SwarmTask[] {
	return inputs.map((input, i) => ({
		id: `t${i + 1}`,
		role: input.role === "test" || input.role === "review" ? input.role : "implement",
		title: input.title?.trim() || `Task ${i + 1}`,
		detail: input.detail?.trim() || input.title?.trim() || `Task ${i + 1}`,
		files: input.role === "review" ? [] : (input.files ?? []).map((f) => f.trim()).filter(Boolean),
		dependsOn: (input.dependsOn ?? []).map((d) => d.trim()).filter(Boolean),
		acceptance: input.acceptance?.trim() || undefined,
		status: "planned" as SwarmTaskStatus,
		wave: 0,
	}));
}

/** Find files claimed by more than one task (potential merge conflicts). */
export function findOwnershipConflicts(tasks: SwarmTask[]): Array<{ file: string; tasks: string[] }> {
	const owners = new Map<string, string[]>();
	for (const t of tasks) {
		for (const f of t.files ?? []) {
			const list = owners.get(f) ?? [];
			list.push(t.id);
			owners.set(f, list);
		}
	}
	return [...owners.entries()]
		.filter(([, ids]) => ids.length > 1)
		.map(([file, ids]) => ({ file, tasks: ids }));
}
