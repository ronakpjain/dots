/** LLM-driven task decomposition: goal -> structured task graph (JSON). */

import { uuidv7 } from "@earendil-works/pi-ai";
import { MAX_TASKS, type SwarmTaskInput } from "./types.ts";

// Loose structural typing so both tool-ctx and command-ctx fit.
export interface ModelRegistryLike {
	complete(
		model: unknown,
		input: { systemPrompt?: string; messages: Array<{ role: "user"; content: unknown[]; timestamp: number }> },
		opts?: Record<string, unknown>,
	): Promise<{ content: Array<{ type: string; text?: string }>; stopReason?: string }>;
	find(provider: string, id: string): unknown;
	hasConfiguredAuth?(model: unknown): boolean;
}

export interface DecomposeCtx {
	modelRegistry: ModelRegistryLike;
	model?: { provider: string; id: string } | null | undefined;
	signal?: AbortSignal | undefined;
}

const SYSTEM = `You are the orchestrator for a parallel coding swarm. Decompose the user's goal into a small set of implementable tasks that can run concurrently in isolated git worktrees.

Rules:
- Produce 3-8 tasks. Fewer, bigger tasks beat many tiny ones (each task pays a full agent startup cost).
- Every task must be independently implementable from its detail text alone: include exact file paths, function/type names, and what "done" looks like.
- Assign disjoint file ownership: no two parallel tasks may edit the same file. List owned files per task. Shared read-only context is fine.
- Use dependsOn ONLY for genuine ordering (e.g. "wire up X" needs "create X"). Prefer dependsOn: [] so waves stay wide.
- Keep each detail under ~1200 chars and each acceptance under ~300 chars.
- If the goal is really one atomic change, return a single task.

Respond with ONLY a JSON object, no prose, no fences:
{"tasks":[{"title":"...","detail":"...","files":["path/to/file.ts"],"dependsOn":[],"acceptance":"..."}]}`;

function extractJson(text: string): unknown {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) throw new Error("no JSON object found");
	return JSON.parse(text.slice(start, end + 1));
}

/** Parse a "provider/id" spec (optional ":thinking" suffix is stripped). */
export function parseModelSpec(spec: string): { provider: string; id: string } | null {
	const cleaned = spec.trim();
	if (!cleaned) return null;
	const noThinking = /:(off|minimal|low|medium|high|xhigh|max)$/.test(cleaned)
		? cleaned.slice(0, cleaned.lastIndexOf(":"))
		: cleaned;
	const slash = noThinking.indexOf("/");
	if (slash <= 0) return null;
	const provider = noThinking.slice(0, slash).trim();
	const id = noThinking.slice(slash + 1).trim();
	return provider && id ? { provider, id } : null;
}

/** Resolve a "provider/id" spec against the registry. Null = unknown model. */
export function resolveModel(registry: ModelRegistryLike, spec: string): { model: unknown; canonical: string } | null {
	const parsed = parseModelSpec(spec);
	if (!parsed) return null;
	const model = registry.find(parsed.provider, parsed.id);
	return model ? { model, canonical: `${parsed.provider}/${parsed.id}` } : null;
}

function sanitizeTasks(raw: unknown): SwarmTaskInput[] {
	if (typeof raw !== "object" || raw === null) throw new Error("bad shape");
	const list = (raw as { tasks?: unknown }).tasks;
	if (!Array.isArray(list) || list.length === 0) throw new Error("empty task list");
	return list.slice(0, MAX_TASKS).map((t, i) => {
		const o = (t ?? {}) as Record<string, unknown>;
		const str = (v: unknown) => (typeof v === "string" ? v : "");
		const strList = (v: unknown) =>
			Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 20) : [];
		return {
			title: str(o.title).slice(0, 160) || `Task ${i + 1}`,
			detail: str(o.detail).slice(0, 2000) || str(o.title).slice(0, 2000) || `Task ${i + 1}`,
			files: strList(o.files),
			dependsOn: strList(o.dependsOn ?? o.after ?? []),
			acceptance: str(o.acceptance).slice(0, 400) || undefined,
		};
	});
}

/**
 * Ask the session model to decompose the goal. Falls back to a single task
 * wrapping the whole goal so the swarm never hard-fails on a bad JSON reply.
 */
export async function decomposeGoal(
	ctx: DecomposeCtx,
	goal: string,
	repoContext: string,
	plannerModel?: unknown,
): Promise<{ tasks: SwarmTaskInput[]; fallback: boolean; rawReply?: string }> {
	const model = plannerModel ?? ctx.model;
	if (!model) return { tasks: [{ title: goal.slice(0, 120), detail: goal }], fallback: true };

	try {
		const response = await ctx.modelRegistry.complete(
			model,
			{
				systemPrompt: SYSTEM,
				messages: [
					{
						role: "user" as const,
						content: [{ type: "text" as const, text: `Goal:\n${goal}\n\nRepo context:\n${repoContext}` }],
						timestamp: Date.now(),
					},
				],
			},
			{ signal: ctx.signal, cacheRetention: "none", sessionId: uuidv7() },
		);
		const text = response.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text ?? "")
			.join("\n");
		const tasks = sanitizeTasks(extractJson(text));
		return { tasks, fallback: false, rawReply: text.slice(0, 4000) };
	} catch (err) {
		return {
			tasks: [{ title: goal.slice(0, 120), detail: goal }],
			fallback: true,
			rawReply: `decomposition failed (${String(err).slice(0, 200)}); running goal as a single task`,
		};
	}
}

/** Remap dependsOn references (titles or t-ids from the model) onto normalized ids. */
export function remapDependencies(titles: string[], ids: string[], tasks: { dependsOn?: string[] }[]): void {
	tasks.forEach((t) => {
		if (!t.dependsOn) return;
		t.dependsOn = t.dependsOn
			.map((dep) => {
				const idx = titles.findIndex((tt) => tt.toLowerCase() === dep.toLowerCase());
				if (idx >= 0) return ids[idx];
				if (ids.includes(dep)) return dep;
				const num = /^t?(\d+)$/.exec(dep.trim());
				if (num) {
					const cand = `t${num[1]}`;
					if (ids.includes(cand)) return cand;
				}
				return null;
			})
			.filter((x): x is string => x !== null);
	});
}
