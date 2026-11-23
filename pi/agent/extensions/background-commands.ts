import { mkdtempSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { checkCommitCommand } from "./commit-message.ts";
import { formatSeconds, MAX_TIMER_SECONDS } from "./named-timers.ts";

const MAX_JOBS = 8;
const MAX_RECENT = 20;
const DEFAULT_TAIL_LINES = 50;
const MAX_TAIL_LINES = 500;
// Pass the path and command as separate arguments; do not interpolate them into the wrapper.
const LOG_WRAPPER = 'exec > "$1" 2>&1 || exit 1; exec bash -c "$2"';

type ActiveJob = { controller: AbortController; startedAt: number; logPath: string; command: string };
type RecentJob = { logPath: string; command: string; finishedAt: number; result: string };

/** Read the last `lines` lines of a log file, with caps for huge logs and long lines. */
async function tailLog(logPath: string, lines: number): Promise<{ output: string; truncated: boolean; totalBytes: number }> {
	const clamped = Math.max(1, Math.min(Math.floor(lines) || DEFAULT_TAIL_LINES, MAX_TAIL_LINES));
	// Read only the tail of huge logs; 256KB comfortably holds 500 typical lines.
	const TAIL_WINDOW = 256 * 1024;
	const handle = await open(logPath, "r");
	let text: string;
	let size = 0;
	let start = 0;
	try {
		({ size } = await handle.stat());
		start = Math.max(0, size - TAIL_WINDOW);
		const buffer = Buffer.alloc(size - start);
		await handle.read(buffer, 0, buffer.length, start);
		text = buffer.toString("utf8");
	} finally {
		await handle.close();
	}
	const allLines = text.split("\n");
	// Drop the partial first line when we started mid-file, and the trailing empty split.
	const cleaned = (start > 0 ? allLines.slice(1) : allLines).map((line) =>
		line.length > 2000 ? `${line.slice(0, 2000)}…` : line,
	);
	if (cleaned.length > 0 && cleaned[cleaned.length - 1] === "") cleaned.pop();
	const truncated = start > 0 || cleaned.length > clamped;
	const tail = cleaned.slice(-clamped).join("\n");
	return { output: tail || "(no output yet)", truncated, totalBytes: size };
}

export default function backgroundCommands(pi: ExtensionAPI): void {
	const jobs = new Map<string, ActiveJob>();
	// Name -> log mapping retained after completion so `/jobs log <name>` keeps
	// working once the job is gone (the log file itself already persists in tmp).
	const recent = new Map<string, RecentJob>();

	const rememberRecent = (name: string, entry: RecentJob): void => {
		recent.delete(name);
		recent.set(name, entry);
		while (recent.size > MAX_RECENT) {
			const oldest = recent.keys().next();
			if (oldest.done) break;
			recent.delete(oldest.value);
		}
	};

	const findLog = (name: string): { logPath: string; command: string; active: boolean } | undefined => {
		const active = jobs.get(name);
		if (active) return { logPath: active.logPath, command: active.command, active: true };
		const done = recent.get(name);
		if (done) return { logPath: done.logPath, command: done.command, active: false };
		return undefined;
	};

	pi.on("session_shutdown", () => {
		for (const job of jobs.values()) job.controller.abort();
		jobs.clear();
		recent.clear();
	});

	pi.registerCommand("jobs", {
		description: "List background commands; /jobs log <name> [lines] to view output, /jobs cancel <name|all> to stop",
		handler: async (args, ctx) => {
			const input = args.trim();
			if (!input) {
				const active = [...jobs].map(([name, job]) =>
					`${name}: ${job.controller.signal.aborted ? "cancelling" : "running"} (${formatSeconds((Date.now() - job.startedAt) / 1000)})\n  $ ${job.command}\n  log: ${job.logPath}`,
				);
				const done = [...recent].map(([name, job]) =>
					`${name}: ${job.result.replace(/\.$/, "")} (${formatSeconds((Date.now() - job.finishedAt) / 1000)} ago)\n  log: ${job.logPath}`,
				);
				const sections = [
					active.length > 0 ? active.join("\n") : undefined,
					done.length > 0 ? `Recent:\n${done.join("\n")}` : undefined,
				].filter(Boolean);
				ctx.ui.notify(sections.join("\n") || "No active background commands.", "info");
				return;
			}
			const cancelMatch = /^cancel\s+(\S+)$/.exec(input);
			if (cancelMatch) {
				const target = cancelMatch[1];
				const selected = [...jobs].filter(([name]) => target === "all" || target === name);
				for (const [, job] of selected) job.controller.abort();
				ctx.ui.notify(selected.length ? `Cancellation requested for ${selected.length} job(s).` : "No matching jobs.", "info");
				return;
			}
			const logMatch = /^log\s+(\S+)(?:\s+(\d+))?$/.exec(input);
			if (logMatch) {
				const found = findLog(logMatch[1]);
				if (!found) {
					ctx.ui.notify(`No job "${logMatch[1]}" (active or recent). See /jobs.`, "warning");
					return;
				}
				try {
					const { output, truncated, totalBytes } = await tailLog(found.logPath, Number(logMatch[2] ?? DEFAULT_TAIL_LINES));
					const header = `$ ${found.command} (${found.active ? "running" : "finished"}, ${totalBytes} bytes${truncated ? ", tail" : ""})`;
					ctx.ui.notify(`${header}\n${output}`, "info");
				} catch (error) {
					ctx.ui.notify(`Could not read log for "${logMatch[1]}": ${String(error)}`, "error");
				}
				return;
			}
			ctx.ui.notify("Usage: /jobs [log <name> [lines] | cancel <name|all>]", "warning");
			return;
		},
	});

	pi.registerTool({
		name: "background_command",
		label: "Background Command",
		description: "Run a named, non-interactive bash command in the current working directory and return immediately. When it exits, Pi asserts a completion message with the exit status and a temporary log path containing full combined stdout and stderr, waking the assistant if idle. Use this for long-running tests, builds, and other finite tasks instead of polling. Do not detach the command or launch an interactive program.",
		parameters: Type.Object({
			name: Type.String({ description: "Unique job name using letters, digits, dots, underscores, or hyphens", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$" }),
			command: Type.String({ description: "Shell command to run", minLength: 1 }),
			timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (default 3600)", minimum: 1, maximum: MAX_TIMER_SECONDS })),
		}),
		async execute(_id, params, _signal, _update, ctx) {
			const { name, command, timeout = 3600 } = params;
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: { started: false }, isError: true });
			if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) || name === "all") return fail("Invalid job name (\"all\" is reserved).");
			if (!command.trim()) return fail("Command must not be empty.");
			if (!Number.isFinite(timeout) || timeout < 1 || timeout > MAX_TIMER_SECONDS) return fail("Invalid job timeout.");
			const violation = checkCommitCommand(command, ctx.cwd);
			if (violation) return fail(violation);
			if (jobs.has(name)) return fail(`Job "${name}" is already active.`);
			if (jobs.size >= MAX_JOBS) return fail(`Too many active jobs (${MAX_JOBS}). See /jobs.`);

			let logPath: string;
			try {
				logPath = join(mkdtempSync(join(tmpdir(), "pi-background-")), "output.log");
				writeFileSync(logPath, "", { flag: "wx", mode: 0o600 });
			} catch (error) {
				return fail(`Could not create a temporary job log: ${String(error)}`);
			}

			const job: ActiveJob = { controller: new AbortController(), startedAt: Date.now(), logPath, command };
			jobs.set(name, job);
			recent.delete(name);
			const { signal } = job.controller;
			void (async () => {
				let result: string;
				try {
					const { code, killed } = await pi.exec("bash", ["-c", LOG_WRAPPER, "pi-background", logPath, command], {
						cwd: ctx.cwd, signal, timeout: timeout * 1000,
					});
					const status = signal.aborted ? "was cancelled" : killed ? "timed out" : "finished";
					result = `${status} (exit ${code}).`;
				} catch (error) {
					result = signal.aborted ? "was cancelled." : `could not run: ${String(error)}`;
				}
				if (jobs.get(name) !== job) return; // Session shut down before completion.
				jobs.delete(name);
				rememberRecent(name, { logPath, command, finishedAt: Date.now(), result });
				const content = `Background job "${name}" ${result}\nCombined stdout/stderr log: ${logPath}`;
				try {
					pi.sendMessage({ customType: "background-command", content, display: true }, { triggerTurn: true, deliverAs: "steer" });
				} catch {
					ctx.ui.notify(content, "warning");
				}
			})();
			return {
				content: [{ type: "text" as const, text: `Started background job "${name}". Pi will assert completion; no polling is needed. Peek with the background_command_log tool or /jobs log ${name}.\nCombined stdout/stderr log: ${logPath}` }],
				details: { started: true, name, logPath },
			};
		},
	});

	pi.registerTool({
		name: "background_command_log",
		label: "Background Command Log",
		description: "Read the current combined stdout/stderr of a background job (active or recently finished). Use this to check progress instead of polling with sleeps. Returns the tail of the log.",
		parameters: Type.Object({
			name: Type.String({ description: "Background job name" }),
			lines: Type.Optional(Type.Number({ description: "Number of trailing lines to return (default 50, max 500)", minimum: 1, maximum: MAX_TAIL_LINES })),
		}),
		async execute(_id, params, _signal, _update, _ctx) {
			const found = findLog(params.name);
			if (!found) {
				return {
					content: [{ type: "text" as const, text: `No background job "${params.name}" (active or recent). Active jobs: ${[...jobs.keys()].join(", ") || "(none)"}.` }],
					details: { started: false },
					isError: true,
				};
			}
			try {
				const { output, truncated, totalBytes } = await tailLog(found.logPath, params.lines ?? DEFAULT_TAIL_LINES);
				const state = found.active ? "running" : "finished";
				return {
					content: [{ type: "text" as const, text: `Background job "${params.name}" is ${state} (${totalBytes} bytes${truncated ? ", showing tail" : ""}).\n${output}` }],
					details: { started: true, name: params.name, logPath: found.logPath, active: found.active },
				};
			} catch (error) {
				return {
					content: [{ type: "text" as const, text: `Could not read log for "${params.name}": ${String(error)}` }],
					details: { started: false },
					isError: true,
				};
			}
		},
	});
}
