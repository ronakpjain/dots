/** Run-directory layout and state.json persistence for swarm runs. */

import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { SWARM_DIR_NAME, type SwarmRunState } from "./types.ts";

export function swarmRoot(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, SWARM_DIR_NAME);
}

export function runDir(cwd: string, runId: string): string {
	return join(swarmRoot(cwd), runId);
}

export function statePath(cwd: string, runId: string): string {
	return join(runDir(cwd, runId), "state.json");
}

export function worktreesDir(cwd: string, runId: string): string {
	return join(runDir(cwd, runId), "worktrees");
}

export function logsDir(cwd: string, runId: string): string {
	return join(runDir(cwd, runId), "logs");
}

/** Create the run directory skeleton. Safe to call when worktrees are disabled. */
export async function initRunDir(cwd: string, runId: string): Promise<string> {
	const dir = runDir(cwd, runId);
	await mkdir(join(dir, "worktrees"), { recursive: true });
	await mkdir(join(dir, "logs"), { recursive: true });
	return dir;
}

export async function saveState(cwd: string, state: SwarmRunState): Promise<void> {
	await mkdir(runDir(cwd, state.runId), { recursive: true });
	await writeFile(statePath(cwd, state.runId), JSON.stringify(state, null, 2), "utf8");
}

export async function loadState(cwd: string, runId: string): Promise<SwarmRunState | null> {
	try {
		const raw = await readFile(statePath(cwd, runId), "utf8");
		return JSON.parse(raw) as SwarmRunState;
	} catch {
		return null;
	}
}

/** Most-recent-first list of run ids that have a state.json. */
export async function listRuns(cwd: string): Promise<Array<{ runId: string; mtime: number }>> {
	let entries: string[] = [];
	try {
		entries = await readdir(swarmRoot(cwd));
	} catch {
		return [];
	}
	const runs: Array<{ runId: string; mtime: number }> = [];
	for (const name of entries) {
		try {
			const st = await stat(statePath(cwd, name));
			if (st.isFile()) runs.push({ runId: name, mtime: st.mtimeMs });
		} catch {
			continue;
		}
	}
	return runs.sort((a, b) => b.mtime - a.mtime);
}
