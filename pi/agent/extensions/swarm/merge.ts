/** Verify + merge: run checks per worktree, apply patches in dependency order. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applyWorktreePatch, removeWorktree, worktreeDiff } from "./git.ts";
import { VERIFY_TIMEOUT_MS, type SwarmTask } from "./types.ts";

type Exec = ExtensionAPI["exec"];

export interface MergeOutcome {
	merged: string[];
	conflicted: Array<{ id: string; reason: string }>;
	empty: string[];
	reviewed: string[];
	report: string;
}

/** Run the verify command inside a worktree. Null = pass (or no verify configured). */
export async function verifyWorktree(
	exec: Exec,
	worktree: string,
	verify: string | undefined,
	taskId: string,
	onEvent?: (msg: string) => void,
): Promise<{ ok: boolean; output: string }> {
	if (!verify) return { ok: true, output: "" };
	onEvent?.(`verifying ${taskId}: ${verify}`);
	const result = await exec("bash", ["-c", verify], { cwd: worktree, timeout: VERIFY_TIMEOUT_MS }).catch(
		(err) => ({ code: 1, stdout: "", stderr: String(err), killed: false as boolean, truncated: false as boolean }),
	);
	const output = `$ ${verify}\n(exit ${result.code})\n${(result.stdout + result.stderr).slice(-3000)}`;
	return { ok: result.code === 0, output };
}

/**
 * Merge completed tasks in wave order. Tasks whose worktree diff is empty are
 * reported as empty (not failures): the worker either made no change or its
 * edits were blocked, and the digest will show which. Failures to apply are
 * recorded as conflicts and their worktrees are kept for manual resolution.
 */
export async function mergeTasks(
	exec: Exec,
	mainCwd: string,
	tasks: SwarmTask[],
	opts: { keepWorktrees: boolean; onEvent?: (msg: string) => void },
): Promise<MergeOutcome> {
	const ordered = [...tasks].sort((a, b) => a.wave - b.wave || a.id.localeCompare(b.id));
	const merged: string[] = [];
	const conflicted: Array<{ id: string; reason: string }> = [];
	const empty: string[] = [];
	const reviewed: string[] = [];

	const { unlink } = await import("node:fs/promises");
	for (const task of ordered) {
		// Review legs are read-only deliverables: capture their status, never
		// merge their (empty) diff, and clean up the worktree.
		if (task.role === "review") {
			if (task.status === "completed") {
				task.status = "reviewed";
				reviewed.push(task.id);
				opts.onEvent?.(`${task.id}: review captured`);
			}
			if (!opts.keepWorktrees && task.worktree) {
				await removeWorktree(exec, mainCwd, task.worktree, task.branch);
			}
			continue;
		}
		if (task.status !== "completed" || !task.worktree) continue;
		const diff = await worktreeDiff(exec, task.worktree).catch(() => null);
		task.filesChanged = diff?.files ?? [];
		const dropPatch = () => {
			if (diff?.patchPath) return unlink(diff.patchPath).catch(() => {});
		};
		if (!diff || diff.files.length === 0) {
			task.status = "completed";
			empty.push(task.id);
			opts.onEvent?.(`${task.id}: no changes — nothing to merge (check the worker log: edits may have been blocked)`);
			if (!opts.keepWorktrees) await removeWorktree(exec, mainCwd, task.worktree, task.branch);
			await dropPatch();
			continue;
		}
		const err = await applyWorktreePatch(exec, mainCwd, task.worktree, task.id);
		if (err) {
			task.status = "merge-conflict";
			conflicted.push({ id: task.id, reason: err });
			opts.onEvent?.(`${task.id}: CONFLICT kept at ${task.worktree}`);
			// Kept deliberately: the worktree is the conflict-resolution workspace.
			continue;
		}
		task.status = "merged";
		merged.push(task.id);
		opts.onEvent?.(`${task.id}: merged (${diff.files.length} files)`);
		if (!opts.keepWorktrees) await removeWorktree(exec, mainCwd, task.worktree, task.branch);
		await dropPatch();
	}

	const lines = [
		`merged: ${merged.length ? merged.join(", ") : "none"}`,
		`empty (no changes): ${empty.length ? empty.join(", ") : "none"}`,
		reviewed.length ? `reviewed: ${reviewed.join(", ")}` : "",
		conflicted.length > 0
			? `conflicts (worktrees kept):\n${conflicted.map((c) => `- ${c.id}: ${c.reason}`).join("\n")}`
			: `conflicts: none`,
	].filter(Boolean);
	return { merged, conflicted, empty, reviewed, report: lines.join("\n") };
}
