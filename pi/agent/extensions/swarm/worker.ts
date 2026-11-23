/** Worker spawning: each task runs as an isolated `pi` subprocess with its own context window. */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

export interface WorkerResult {
	status: "completed" | "failed" | "aborted";
	output: string;
	messages: Message[];
	stderr: string;
	exitCode: number | null;
	usage: { input: number; output: number; cost: number; turns: number };
	model?: string;
	errorMessage?: string;
}

export interface WorkerOpts {
	taskId: string;
	taskTitle: string;
	prompt: string;
	cwd: string;
	systemPrompt: string;
	model?: string;
	thinking?: string;
	timeoutMs: number;
	signal?: AbortSignal;
	logPath: string;
	onProgress?: (msg: string) => void;
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (/^(node|bun)(\.exe)?$/.test(execName)) return { command: "pi", args };
	return { command: process.execPath, args };
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

/** Run a single worker. Full transcript streams to logPath; only the digest is returned. */
export async function runWorker(opts: WorkerOpts): Promise<WorkerResult> {
	const messages: Message[] = [];
	let stderr = "";
	const usage = { input: 0, output: 0, cost: 0, turns: 0 };
	let model: string | undefined;
	let errorMessage: string | undefined;
	let finalStopReason: string | undefined;

	const logStream = fs.createWriteStream(opts.logPath, { flags: "w" });
	const log = (line: string) => {
		logStream.write(`${line}\n`);
	};

	const result: WorkerResult = {
		status: "failed",
		output: "",
		messages,
		stderr,
		exitCode: null,
		usage,
	};

	try {
		log(`# swarm worker ${opts.taskId}: ${opts.taskTitle}`);
		log(`# cwd: ${opts.cwd}`);
		log(`# started: ${new Date().toISOString()}`);

		// System prompt travels via temp file so argv stays small and secrets never appear in ps.
		const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-swarm-"));
		const promptFile = path.join(tmpDir, `system-${opts.taskId}.md`);
		try {
			await withFileMutationQueue(promptFile, () =>
				fs.promises.writeFile(promptFile, opts.systemPrompt, { encoding: "utf-8", mode: 0o600 }),
			);

			const args = ["--mode", "json", "-p", "--no-session"];
			if (opts.model) args.push("--model", opts.model);
			if (opts.thinking) args.push("--thinking", opts.thinking);
			args.push("--append-system-prompt", promptFile, `Task: ${opts.prompt}`);

			if (opts.signal?.aborted) {
				result.status = "aborted";
				result.errorMessage = "aborted before start";
				return result;
			}

			opts.onProgress?.(`worker ${opts.taskId} starting`);

			const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }>(
				(resolve) => {
					let settled = false;
					let exited = false;
					let buffer = "";
					let wasAborted = false;
					let killTimer: ReturnType<typeof setTimeout> | undefined;

					const finish = (r: { code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }) => {
						if (settled) return;
						settled = true;
						if (killTimer) clearTimeout(killTimer);
						opts.signal?.removeEventListener("abort", onAbort);
						resolve(r);
					};
					const onAbort = () => {
						if (exited || proc.exitCode !== null || proc.signalCode !== null) return;
						wasAborted = true;
						result.status = "aborted";
						if (!proc.kill("SIGTERM")) return;
						killTimer = setTimeout(() => {
							try {
								proc.kill("SIGKILL");
							} catch {
								/* gone */
							}
						}, 5000);
					};

					let proc: ReturnType<typeof spawn>;
					try {
						const invocation = getPiInvocation(args);
						proc = spawn(invocation.command, invocation.args, {
							cwd: opts.cwd,
							shell: false,
							stdio: ["ignore", "pipe", "pipe"],
						});
					} catch (error) {
						finish({ code: null, signal: null, spawnError: error instanceof Error ? error : new Error(String(error)) });
						return;
					}

					const processLine = (line: string) => {
						if (!line.trim()) return;
						log(line);
						let event: { type?: string; message?: Message };
						try {
							event = JSON.parse(line);
						} catch {
							return;
						}
						if (event.type !== "message_end" || !event.message) return;
						const msg = event.message;
						if (msg.role !== "assistant" && msg.role !== "user" && msg.role !== "toolResult") return;
						messages.push(msg);
						if (msg.role === "assistant") {
							usage.turns++;
							usage.input += msg.usage.input;
							usage.output += msg.usage.output;
							usage.cost += msg.usage.cost.total;
							if (!model) model = msg.model;
							if (msg.stopReason === "error") errorMessage = msg.errorMessage;
						finalStopReason = msg.stopReason;
							// Lightweight progress: tool names only, never file contents.
							for (const part of msg.content) {
								if (part.type === "toolCall") opts.onProgress?.(`worker ${opts.taskId}: ${part.name}`);
							}
						}
					};

					let stdoutBuf = "";
					proc.stdout?.on("data", (data) => {
						stdoutBuf += data.toString();
						const lines = stdoutBuf.split("\n");
						stdoutBuf = lines.pop() || "";
						for (const line of lines) processLine(line);
					});
					proc.stderr?.on("data", (data) => {
						stderr += data.toString();
					});
					proc.on("exit", () => {
						exited = true;
					});
					const timer = setTimeout(() => {
						if (!exited) {
							errorMessage = `timed out after ${Math.round(opts.timeoutMs / 60000)}m`;
							try {
								proc.kill("SIGTERM");
							} catch {
								/* gone */
							}
						}
					}, opts.timeoutMs);
					if (timer.unref) timer.unref();
					proc.on("close", (code, sig) => {
						clearTimeout(timer);
						if (stdoutBuf.trim()) processLine(stdoutBuf);
						void wasAborted;
						finish({ code, signal: sig });
					});
					proc.on("error", (error) => {
						clearTimeout(timer);
						finish({ code: null, signal: null, spawnError: error });
					});

					if (opts.signal) {
						if (opts.signal.aborted) onAbort();
						else opts.signal.addEventListener("abort", onAbort, { once: true });
					}
				},
			);

			result.exitCode = outcome.code;
			result.stderr = stderr.slice(-4000);
			if (result.status !== "aborted") {
				if (outcome.spawnError) {
					result.status = "failed";
					errorMessage = `spawn failed: ${outcome.spawnError.message}`;
				} else if (outcome.signal) {
					result.status = "failed";
					errorMessage = errorMessage ?? `terminated by ${outcome.signal}`;
				} else if (finalStopReason === "error") {
					result.status = "failed";
					errorMessage = errorMessage ?? "worker model returned an error";
				} else if (outcome.code !== 0) {
					result.status = "failed";
					errorMessage =
						errorMessage ?? `exit ${outcome.code}: ${(stderr.trim() || getFinalOutput(messages)).slice(0, 500)}`;
				} else {
					result.status = "completed";
				}
			}
			result.output = getFinalOutput(messages) || "(no output)";
			result.messages = messages;
			result.model = model;
			result.errorMessage = result.status === "completed" ? undefined : errorMessage;
			log(`# finished: ${result.status} exit=${outcome.code} turns=${usage.turns}`);
			return result;
		} finally {
			await fs.promises.unlink(promptFile).catch(() => {});
			await fs.promises.rmdir(tmpDir).catch(() => {});
		}
	} finally {
		logStream.end();
	}
}

/** Bounded concurrency map (worker waves). */
export async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		new Array(limit).fill(null).map(async () => {
			while (true) {
				const i = next++;
				if (i >= items.length) return;
				results[i] = await fn(items[i], i);
			}
		}),
	);
	return results;
}

/** Compress a worker's raw output to a handoff digest (budgets main-context tokens). */
export function digestOutput(output: string, budgetChars: number): string {
	const text = output.trim() || "(no output)";
	if (text.length <= budgetChars) return text;
	return `${text.slice(0, budgetChars)}\n\n…[digest truncated: ${text.length - budgetChars} chars omitted; full log on disk]`;
}
