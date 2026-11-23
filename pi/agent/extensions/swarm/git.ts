/** Git + worktree orchestration. All git access goes through pi.exec. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { logsDir, worktreesDir } from "./state.ts";
import { slugify, type SwarmTask } from "./types.ts";

type Exec = ExtensionAPI["exec"];

export interface GitInfo {
	isRepo: boolean;
	root?: string;
	branch?: string;
	commit?: string;
	dirty?: boolean;
}

export async function detectGit(exec: Exec, cwd: string): Promise<GitInfo> {
	try {
		const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 10_000 });
		if (top.code !== 0) return { isRepo: false };
		const root = top.stdout.trim();
		const branch = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 10_000 });
		const commit = await exec("git", ["rev-parse", "HEAD"], { cwd, timeout: 10_000 });
		const status = await exec("git", ["status", "--porcelain", "--untracked-files=no"], { cwd, timeout: 15_000 });
		return {
			isRepo: true,
			root,
			branch: branch.code === 0 ? branch.stdout.trim() : undefined,
			commit: commit.code === 0 ? commit.stdout.trim() : undefined,
			dirty: status.code === 0 ? status.stdout.trim().length > 0 : undefined,
		};
	} catch {
		return { isRepo: false };
	}
}

/** Short repo map for the briefing packet (bounded, never dumps file contents). */
export async function repoMap(exec: Exec, cwd: string, root: string, limit = 120): Promise<string> {
	try {
		const out = await exec("git", ["ls-files"], { cwd: root, timeout: 15_000 });
		if (out.code !== 0) return "(could not list tracked files)";
		const files = out.stdout.split("\n").map((f) => f.trim()).filter(Boolean);
		const shown = files.slice(0, limit);
		const extra = files.length > shown.length ? `\n… +${files.length - shown.length} more tracked files` : "";
		return `${files.length} tracked files:\n${shown.join("\n")}${extra}`;
	} catch {
		return "(repo map unavailable)";
	}
}

/** Read a conventions file (AGENTS.md / CLAUDE.md / CONTRIBUTING.md) if present, truncated. */
export async function readConventions(exec: Exec, root: string): Promise<string> {
	for (const name of ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"]) {
		try {
			const out = await exec("git", ["show", `HEAD:${name}`], { cwd: root, timeout: 10_000 });
			if (out.code === 0 && out.stdout.trim()) {
				const text = out.stdout.trim();
				return `${name} (first 3000 chars):\n${text.slice(0, 3000)}${text.length > 3000 ? "\n…[truncated]" : ""}`;
			}
		} catch {
			continue;
		}
	}
	return "(no AGENTS.md / CLAUDE.md / CONTRIBUTING.md found)";
}

export interface WorktreeSetup {
	path: string;
	branch: string;
}

/** Create one worktree per task, branched from the base commit. Best-effort cleanup on failure. */
export async function createWorktrees(
	exec: Exec,
	opts: { cwd: string; runId: string; baseCommit?: string; tasks: SwarmTask[] },
	onEvent?: (msg: string) => void,
): Promise<void> {
	const created: SwarmTask[] = [];
	for (const task of opts.tasks) {
		const slug = slugify(task.title);
		const path = `${worktreesDir(opts.cwd, opts.runId)}/${task.id}-${slug}`;
		const branch = `swarm/${opts.runId}/${task.id}-${slug}`;
		const startPoint = opts.baseCommit ?? "HEAD";
		const result = await exec("git", ["worktree", "add", path, "-b", branch, startPoint], {
			cwd: opts.cwd,
			timeout: 60_000,
		});
		if (result.code !== 0) {
			const detail = (result.stderr || result.stdout).trim().slice(0, 500) || `exit ${result.code}`;
			// Roll back the ones we already created so a failed setup never litters worktrees.
			for (const done of created) {
				if (done.worktree) await removeWorktree(exec, opts.cwd, done.worktree, done.branch).catch(() => {});
			}
			throw new Error(`git worktree add failed for ${task.id} (${task.title}): ${detail}`);
		}
		task.worktree = path;
		task.branch = branch;
		created.push(task);
		onEvent?.(`worktree ${task.id} → ${branch}`);
	}
}

/** Diff stat + changed file list for a worktree (stages everything in the worktree index first). */
export async function worktreeDiff(
	exec: Exec,
	worktree: string,
): Promise<{ files: string[]; stat: string; patchBytes: number; patchPath: string }> {
	await exec("git", ["add", "-A", "--", ".", ":(exclude)SCRATCHPAD.md"], { cwd: worktree, timeout: 60_000 });
	const names = await exec("git", ["diff", "--cached", "--name-only", "-z", "--", ".", ":(exclude)SCRATCHPAD.md"], {
		cwd: worktree,
		timeout: 60_000,
	});
	const files =
		names.code === 0
			? names.stdout.split("\0").map((f) => f.trim()).filter(Boolean)
			: [];
	const stat = await exec("git", ["diff", "--cached", "--stat", "--", ".", ":(exclude)SCRATCHPAD.md"], {
		cwd: worktree,
		timeout: 60_000,
	});
	const patch = await exec("git", ["diff", "--cached", "--binary", "--", ".", ":(exclude)SCRATCHPAD.md"], {
		cwd: worktree,
		timeout: 120_000,
	});
	const patchPath = `${worktree}.patch`;
	if (patch.code === 0 && patch.stdout) {
		const { writeFile } = await import("node:fs/promises");
		await writeFile(patchPath, patch.stdout, "utf8");
	}
	return {
		files,
		stat: stat.code === 0 ? stat.stdout.trim() : "",
		patchBytes: patch.stdout?.length ?? 0,
		patchPath,
	};
}

/**
 * Bring a dependent task's worktree up to date with its dependencies' changes.
 * The patches are committed as a synthetic baseline so the task's eventual diff
 * (and merge) contains only its own edits, not the dependencies' again.
 */
export async function applyDependencyBaseline(
	exec: Exec,
	worktree: string,
	deps: SwarmTask[],
	onEvent?: (msg: string) => void,
): Promise<string[]> {
	const { writeFile, unlink } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const applied: string[] = [];

	for (const dep of deps) {
		if (!dep.worktree) continue;
		const staged = await exec("git", ["add", "-A", "--", ".", ":(exclude)SCRATCHPAD.md"], {
			cwd: dep.worktree,
			timeout: 60_000,
		});
		if (staged.code !== 0) {
			throw new Error(`could not stage dependency ${dep.id}: ${(staged.stderr || staged.stdout).slice(0, 300)}`);
		}
		const diff = await exec(
			"git",
			["diff", "--cached", "--binary", "--", ".", ":(exclude)SCRATCHPAD.md"],
			{ cwd: dep.worktree, timeout: 120_000 },
		);
		if (diff.code !== 0) {
			throw new Error(`could not diff dependency ${dep.id}: ${(diff.stderr || diff.stdout).slice(0, 300)}`);
		}
		if (!diff.stdout.trim()) {
			onEvent?.(`${dep.id}: no changes to carry forward`);
			continue;
		}
		const tmp = join(
			tmpdir(),
			`swarm-dep-${dep.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.patch`,
		);
		try {
			await writeFile(tmp, diff.stdout, "utf8");
			const check = await exec("git", ["apply", "--check", tmp], { cwd: worktree, timeout: 60_000 });
			if (check.code !== 0) {
				throw new Error(
					`dependency ${dep.id} changes conflict with ${worktree}: ${(check.stderr || check.stdout).slice(0, 400)}`,
				);
			}
			const apply = await exec("git", ["apply", tmp], { cwd: worktree, timeout: 120_000 });
			if (apply.code !== 0) {
				throw new Error(
					`could not apply dependency ${dep.id} to ${worktree}: ${(apply.stderr || apply.stdout).slice(0, 400)}`,
				);
			}
			applied.push(dep.id);
		} finally {
			await unlink(tmp).catch(() => {});
		}
	}

	if (applied.length > 0) {
		const add = await exec("git", ["add", "-A", "--", ".", ":(exclude)SCRATCHPAD.md"], {
			cwd: worktree,
			timeout: 60_000,
		});
		if (add.code !== 0) {
			throw new Error(`could not stage dependency baseline: ${(add.stderr || add.stdout).slice(0, 300)}`);
		}
		const commit = await exec(
			"git",
			[
				"-c",
				"user.name=swarm",
				"-c",
				"user.email=swarm@localhost",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--no-verify",
				"-m",
				`swarm: dependency baseline (${applied.join(", ")})`,
			],
			{ cwd: worktree, timeout: 60_000 },
		);
		if (commit.code !== 0) {
			throw new Error(`could not create dependency baseline: ${(commit.stderr || commit.stdout).slice(0, 400)}`);
		}
		onEvent?.(`dependency baseline committed from ${applied.join(", ")}`);
	}

	return applied;
}

/** Apply a worktree's staged diff onto the main checkout. Returns null on success or an error string. */
export async function applyWorktreePatch(
	exec: Exec,
	mainCwd: string,
	worktree: string,
	taskId: string,
): Promise<string | null> {
	// Re-derive the patch straight from the worktree so merge never uses a stale file.
	const patch = await exec("git", ["diff", "--cached", "--binary", "--", ".", ":(exclude)SCRATCHPAD.md"], {
		cwd: worktree,
		timeout: 120_000,
	});
	if (patch.code !== 0) return `could not produce diff for ${taskId}: ${(patch.stderr || patch.stdout).slice(0, 300)}`;
	if (!patch.stdout.trim()) return null; // Nothing changed: trivially merged.
	// pi.exec has no stdin; write the patch through a temp file and apply from there.
	const { writeFile, unlink } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const tmp = join(tmpdir(), `swarm-${taskId}-${Date.now()}.patch`);
	try {
		await writeFile(tmp, patch.stdout, "utf8");
		const dry = await exec("git", ["apply", "--check", "--whitespace=fix", tmp], {
			cwd: mainCwd,
			timeout: 60_000,
		});
		if (dry.code !== 0) {
			const reason = (dry.stderr || dry.stdout).trim().slice(0, 400) || `exit ${dry.code}`;
			return `patch for ${taskId} does not apply cleanly (likely overlaps another task's files): ${reason}`;
		}
		const apply = await exec("git", ["apply", "--whitespace=fix", "--index", tmp], {
			cwd: mainCwd,
			timeout: 120_000,
		});
		if (apply.code !== 0) {
			const reason = (apply.stderr || apply.stdout).trim().slice(0, 400) || `exit ${apply.code}`;
			return `git apply failed for ${taskId}: ${reason}`;
		}
		return null;
	} finally {
		await unlink(tmp).catch(() => {});
	}
}

/** Force-remove a worktree and delete its branch (best effort, never throws). */
export async function removeWorktree(exec: Exec, mainCwd: string, path: string, branch?: string): Promise<void> {
	try {
		await exec("git", ["worktree", "remove", "--force", path], { cwd: mainCwd, timeout: 60_000 });
	} catch {
		/* ignore */
	}
	if (branch) {
		try {
			await exec("git", ["branch", "-D", branch], { cwd: mainCwd, timeout: 30_000 });
		} catch {
			/* ignore */
		}
	}
}

/** Full worktree log path for a task (full transcript lives here; only digests enter context). */
export function taskLogPath(cwd: string, runId: string, taskId: string): string {
	return `${logsDir(cwd, runId)}/${taskId}.log`;
}
