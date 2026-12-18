/**
 * Shared-VM client mode for subagents.
 *
 * A parent pi session runs the Gondolin VM and exports its session id plus a
 * small info blob through the environment (GONDOLIN_OCI_SESSION /
 * GONDOLIN_OCI_SESSION_INFO) and a file-based registry
 * (~/.cache/gondolin/pi-oci-sessions/<id>.json). Subagent children that
 * inherit the environment pick up the env vars; children spawned in a fresh
 * environment (terminal-multiplexer panes) find the parent via the registry.
 * Instead of booting their own VM, they attach to the parent's VM through
 * gondolin's session IPC socket:
 *
 *   - `bash` runs over the session IPC (exec control protocol, one socket
 *     connection per exec, credit-window flow control — same pattern as
 *     `gondolin exec`).
 *   - File operations for the workspace and configured mounts run directly on
 *     the host. That is equivalent to going through the guest: the parent's
 *     VFS providers are host-backed (ShadowProvider over RealFSProvider) and
 *     write through.
 *   - Guest-only paths (outside every mount, e.g. /etc/pi-gondolin-oci/AGENTS.md)
 *     fall back to small exec shims (`cat`, `test -e`, `ls -1 -A`, ...).
 *
 * Any failure — dead parent session, cwd not covered by the parent's mounts,
 * socket errors — makes `tryClientSession` return undefined so the caller
 * falls back to booting a fresh VM.
 *
 * Abort semantics: the control protocol has no per-process kill. Aborting an
 * exec closes the socket connection and the tool call fails; the command may
 * keep running inside the sandboxed guest.
 */

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { connectToSession, findSession } from "@earendil-works/gondolin";

export const SESSION_ENV = "GONDOLIN_OCI_SESSION";
export const SESSION_INFO_ENV = "GONDOLIN_OCI_SESSION_INFO";

export interface SessionMountEntry {
	guestPath: string; // absolute guest path
	hostPath: string; // absolute host path
	mode: "ro" | "rw";
}

/** Info blob a parent session exports for its children. */
export interface ParentSessionInfo {
	id: string; // gondolin session id (VM id)
	hostCwd: string; // parent process cwd (workspace host root)
	guestWorkspace: string; // guest mount point of the workspace
	mounts: SessionMountEntry[]; // additional mounts (longest guestPath first)
	maskedFiles: string[]; // absolute guest paths shadowed from the guest
	shellPath: string; // guest shell
	imageNote: string; // " OCI image: ..." note for prompts/notifications
}

export function exportSessionEnv(info: ParentSessionInfo): void {
	process.env[SESSION_ENV] = info.id;
	process.env[SESSION_INFO_ENV] = JSON.stringify(info);
}

// ---------------------------------------------------------------------------
// File-based session registry
// ---------------------------------------------------------------------------
// Environment variables only reach children that inherit this process's
// environment. Subagents spawned in a terminal-multiplexer pane get a fresh
// login-shell environment instead, so the env handoff above never reaches
// them and every child would boot its own VM. The registry below lets such
// children discover a live parent session on the same machine:
//
//   <registry>/<session-id>.json  ->  { info: ParentSessionInfo, pid, createdAt }
//
// The entry is written once the parent's VM is running and removed on
// shutdown. Children pick the live session whose host cwd covers their own,
// deepest match first, and verify liveness through gondolin's findSession()
// (pid + socket check) before attaching.

export const REGISTRY_DIR_ENV = "GONDOLIN_OCI_REGISTRY_DIR";

export function registryDir(): string {
	return (
		process.env[REGISTRY_DIR_ENV]?.trim() ||
		path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), ".cache"), "gondolin", "pi-oci-sessions")
	);
}

function registryEntryPath(id: string): string {
	return path.join(registryDir(), `${id}.json`);
}

/** Record this session's VM so env-less children (mux panes) can find it. */
export async function registerSessionEntry(info: ParentSessionInfo): Promise<void> {
	const dir = registryDir();
	await fsp.mkdir(dir, { recursive: true });
	const entry = { info, pid: process.pid, createdAt: new Date().toISOString() };
	await fsp.writeFile(registryEntryPath(info.id), JSON.stringify(entry), { encoding: "utf8" });
}

/** Remove this session's registry entry (best effort, e.g. on shutdown). */
export async function unregisterSessionEntry(id: string): Promise<void> {
	try {
		await fsp.rm(registryEntryPath(id), { force: true });
	} catch {
		// best effort
	}
}

interface RegistryEntry {
	info: ParentSessionInfo;
	pid?: number;
	createdAt?: string;
}

function parseRegistryEntry(raw: string): RegistryEntry | undefined {
	try {
		const parsed = JSON.parse(raw) as { info?: Partial<ParentSessionInfo>; pid?: number; createdAt?: string };
		const info = parsed.info;
		if (
			!info ||
			typeof info.id !== "string" ||
			typeof info.hostCwd !== "string" ||
			typeof info.guestWorkspace !== "string" ||
			!Array.isArray(info.mounts) ||
			!Array.isArray(info.maskedFiles) ||
			typeof info.shellPath !== "string" ||
			typeof info.imageNote !== "string"
		) {
			return undefined;
		}
		return {
			info: {
				id: info.id,
				hostCwd: info.hostCwd,
				guestWorkspace: info.guestWorkspace,
				mounts: info.mounts.map((m) => ({
						guestPath: m.guestPath,
					hostPath: m.hostPath,
					mode: m.mode === "ro" ? "ro" : "rw",
				})),
				maskedFiles: info.maskedFiles,
				shellPath: info.shellPath,
				imageNote: info.imageNote,
			},
			pid: parsed.pid,
			createdAt: parsed.createdAt,
		};
	} catch {
		return undefined;
	}
}

async function listSessionEntries(): Promise<RegistryEntry[]> {
	let files: string[];
	try {
		files = await fsp.readdir(registryDir());
	} catch {
		return [];
	}
	const entries: RegistryEntry[] = [];
	for (const file of files) {
		if (!file.endsWith(".json")) continue;
		try {
			const raw = await fsp.readFile(path.join(registryDir(), file), "utf8");
			const entry = parseRegistryEntry(raw);
			if (entry) entries.push(entry);
		} catch {
			// unreadable/corrupt entry: skip it
		}
	}
	return entries;
}

function hostPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Find a live parent session covering localCwd without env vars:
 * live pid + live gondolin session + deepest hostCwd coverage wins.
 */
export async function findParentFromRegistry(localCwd: string): Promise<ParentSessionInfo | undefined> {
	const entries = await listSessionEntries();
	const dead: Promise<void>[] = [];
	let best: { info: ParentSessionInfo; depth: number; createdAt: number } | undefined;
	for (const entry of entries) {
		if (entry.pid !== undefined && !hostPidAlive(entry.pid)) {
			// Opportunistic GC: the owning pi process is gone; gondolin's own
			// session gc may not have run yet. Harmless if it races a live session
			// whose entry was rewritten (the write wins over this rm).
			dead.push(unregisterSessionEntry(entry.info.id));
			continue;
		}
		if (!coversHostPath(entry.info, localCwd)) continue;
		// A custom guest workspace cannot be shared (guestToHost maps under
		// info.guestWorkspace while children generate host-identical paths).
		if (entry.info.guestWorkspace !== entry.info.hostCwd) continue;
		const depth = entry.info.hostCwd.length;
		const createdAt = Date.parse(entry.createdAt ?? "") || 0;
		if (!best || depth > best.depth || (depth === best.depth && createdAt > best.createdAt)) {
			best = { info: entry.info, depth, createdAt };
		}
	}
	await Promise.allSettled(dead);
	return best?.info;
}

export function parseSessionEnv(): ParentSessionInfo | undefined {
	const id = process.env[SESSION_ENV]?.trim();
	const rawInfo = process.env[SESSION_INFO_ENV]?.trim();
	if (!id || !rawInfo) return undefined;
	try {
		const parsed = JSON.parse(rawInfo) as Partial<ParentSessionInfo>;
		if (
			typeof parsed.id !== "string" ||
			typeof parsed.hostCwd !== "string" ||
			typeof parsed.guestWorkspace !== "string" ||
			!Array.isArray(parsed.mounts) ||
			!Array.isArray(parsed.maskedFiles) ||
			typeof parsed.shellPath !== "string" ||
			typeof parsed.imageNote !== "string"
		) {
			return undefined;
		}
		return {
			id,
			hostCwd: parsed.hostCwd,
			guestWorkspace: parsed.guestWorkspace,
			mounts: parsed.mounts.map((m) => ({
				guestPath: m.guestPath,
				hostPath: m.hostPath,
				mode: m.mode === "ro" ? "ro" : "rw",
			})),
			maskedFiles: parsed.maskedFiles,
			shellPath: parsed.shellPath,
			imageNote: parsed.imageNote,
		};
	} catch {
		return undefined;
	}
}

function isInside(root: string, value: string): boolean {
	const relative = path.relative(root, value);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Longest-prefix guest→host mapping for a guest path; null = guest-only. */
export function guestToHost(info: ParentSessionInfo, guestPath: string): { hostPath: string; mode: "ro" | "rw" } | null {
	const p = path.posix.normalize(guestPath);
	if (p === info.guestWorkspace || p.startsWith(info.guestWorkspace + "/")) {
		const rel = p.slice(info.guestWorkspace.length);
		return { hostPath: rel ? path.join(info.hostCwd, rel) : info.hostCwd, mode: "rw" };
	}
	for (const mount of [...info.mounts].sort((a, b) => b.guestPath.length - a.guestPath.length)) {
		if (p === mount.guestPath || p.startsWith(mount.guestPath + "/")) {
			const rel = p.slice(mount.guestPath.length);
			return { hostPath: rel ? path.join(mount.hostPath, rel) : mount.hostPath, mode: mount.mode };
		}
	}
	return null;
}

/** Whether a host path is covered by the parent's writable mounts. */
export function coversHostPath(info: ParentSessionInfo, hostPath: string): boolean {
	if (isInside(info.hostCwd, hostPath)) return true;
	return info.mounts.some((m) => m.mode === "rw" && isInside(m.hostPath, hostPath));
}

function posixNormalize(guestPath: string): string {
	return path.posix.normalize(guestPath.startsWith("/") ? guestPath : `/${guestPath}`);
}

// ---------------------------------------------------------------------------
// exec over the session IPC socket
// ---------------------------------------------------------------------------

const OUTPUT_FRAME_HEADER = 5; // u8 tag + u32 id (big-endian)

function decodeOutputFrame(frame: Buffer): { id: number; stream: "stdout" | "stderr"; data: Buffer } | null {
	if (frame.length < OUTPUT_FRAME_HEADER) return null;
	const tag = frame[0];
	if (tag !== 1 && tag !== 2) return null;
	const id = frame.readUInt32BE(1);
	return { id, stream: tag === 1 ? "stdout" : "stderr", data: frame.subarray(OUTPUT_FRAME_HEADER) };
}

export type ClientOutputChunk = {
	stream: "stdout" | "stderr";
	data: Buffer;
	text: string;
};

export interface ClientExecOptions {
	cwd?: string;
	env?: Record<string, string>;
	signal?: AbortSignal;
	stdout?: unknown; // accepted for interface compatibility; always piped
	stderr?: unknown;
}

export interface ClientExecResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	stdoutBuffer: Buffer;
	stderrBuffer: Buffer;
	signal?: number;
}

interface RawExecResult {
	exitCode: number;
	signal?: number;
}

/**
 * A thenable exec handle mirroring gondolin's ExecProcess: `output()` streams
 * chunks while awaiting the handle yields the final result.
 */
export class ClientExecProcess {
	readonly stdoutBuffer: Buffer[] = [];
	readonly stderrBuffer: Buffer[] = [];
	private readonly queue: ClientOutputChunk[] = [];
	private waiters: Array<() => void> = [];
	private finished = false;
	private readonly done: Promise<RawExecResult>;
	#client: ReturnType<typeof connectToSession> | null;
	#onLost?: () => void;
	private readonly requestId: number;

	constructor(
		requestId: number,
		client: ReturnType<typeof connectToSession>,
		done: Promise<RawExecResult>,
		onLost?: () => void,
	) {
		this.requestId = requestId;
		this.#client = client;
		this.#onLost = onLost;
		this.done = done.finally(() => {
			this.finished = true;
			this.flush();
			this.#client?.close();
			this.#client = null;
		});
	}

	push(chunk: ClientOutputChunk): void {
		(chunk.stream === "stdout" ? this.stdoutBuffer : this.stderrBuffer).push(chunk.data);
		this.queue.push(chunk);
		this.flush();
	}

	private flush(): void {
		for (const waiter of this.waiters.splice(0)) waiter();
	}

	async *output(): AsyncIterableIterator<ClientOutputChunk> {
		for (;;) {
			const chunk = this.queue.shift();
			if (chunk) {
				yield chunk;
				continue;
			}
			if (this.finished) return;
			await new Promise<void>((resolve) => this.waiters.push(resolve));
		}
	}

	then<T, U>(
		onFulfilled?: ((value: ClientExecResult) => T | PromiseLike<T>) | null,
		onRejected?: ((reason: unknown) => U | PromiseLike<U>) | null,
	): Promise<T | U> {
		return this.done
			.then((raw) => ({
				...raw,
				stdoutBuffer: Buffer.concat(this.stdoutBuffer),
				stderrBuffer: Buffer.concat(this.stderrBuffer),
			}))
			.then((partial) => ({
				...partial,
				stdout: partial.stdoutBuffer.toString("utf8"),
				stderr: partial.stderrBuffer.toString("utf8"),
			}))
			.then(onFulfilled, onRejected);
	}

	/** Send a stdin chunk (base64-encoded in the control protocol). */
	writeStdin(data: Buffer | string): void {
		this.#client?.send({
			type: "stdin",
			id: this.requestId,
			data: typeof data === "string" ? Buffer.from(data).toString("base64") : data.toString("base64"),
		});
	}

	endStdin(): void {
		this.#client?.send({ type: "stdin", id: this.requestId, eof: true });
	}

	abort(): void {
		// No per-process kill in the protocol: drop the connection and let the
		// pending result reject; the command may keep running in the guest.
		this.#onLost = undefined;
		this.#client?.close();
		this.#client = null;
	}
}

function execOnSession(
	socketPath: string,
	argv: string[],
	options: ClientExecOptions,
	onLost?: () => void,
): ClientExecProcess {
	const requestId = 1;
	let done = false;
	let resolveDone!: (result: RawExecResult) => void;
	let rejectDone!: (err: Error) => void;
	const donePromise = new Promise<RawExecResult>((resolve, reject) => {
		resolveDone = resolve;
		rejectDone = reject;
	});

	const client = connectToSession(socketPath, {
		onJson: (message) => {
			if (done) return;
			if (message.type === "exec_response" && message.id === requestId) {
				done = true;
				resolveDone({ exitCode: message.exit_code, signal: message.signal });
			} else if (message.type === "error") {
				if (message.id !== undefined && message.id !== requestId) return;
				if (message.id === requestId && (message.code === "stdin_backpressure" || message.code === "stdin_chunk_too_large")) {
					return;
				}
				done = true;
				rejectDone(new Error(`gondolin session error ${message.code}: ${message.message}`));
			}
		},
		onBinary: (frame: Buffer) => {
			const decoded = decodeOutputFrame(frame);
			if (!decoded || decoded.id !== requestId) return;
			proc.push({ stream: decoded.stream, data: decoded.data, text: decoded.data.toString("utf8") });
			// Return flow-control credits.
			client.send({
				type: "exec_window",
				id: requestId,
				...(decoded.stream === "stdout" ? { stdout: decoded.data.length } : { stderr: decoded.data.length }),
			});
		},
		onClose: (error) => {
			if (done) return;
			done = true;
			rejectDone(error ?? new Error("gondolin session connection closed"));
			onLost?.();
		},
	});

	const envEntries = options.env
		? Object.entries(options.env).map(([key, value]) => `${key}=${value}`)
		: undefined;
	client.send({
		type: "exec",
		id: requestId,
		cmd: argv[0],
		argv: argv.slice(1),
		...(envEntries ? { env: envEntries } : {}),
		...(options.cwd ? { cwd: options.cwd } : {}),
		stdout_window: 1024 * 1024,
		stderr_window: 1024 * 1024,
	});

	const proc = new ClientExecProcess(requestId, client, donePromise, onLost);
	options.signal?.addEventListener(
		"abort",
		() => {
			proc.abort();
			// Programmatic client close suppresses connectToSession's onClose
			// callback, so settle the pending exec here.
			if (!done) {
				done = true;
				rejectDone(new Error("aborted"));
			}
		},
		{ once: true },
	);
	return proc;
}

// ---------------------------------------------------------------------------
// Client VM: a gondolin-VM-compatible surface backed by host fs + IPC exec
// ---------------------------------------------------------------------------

function guestError(code: string, guestPath: string): Error {
	return Object.assign(new Error(`${code}: ${guestPath}`), { code });
}

class ClientVmStat {
	private readonly directory: boolean;
	private readonly file: boolean;

	constructor(directory: boolean, file: boolean) {
		this.directory = directory;
		this.file = file;
	}
	isDirectory(): boolean {
		return this.directory;
	}
	isFile(): boolean {
		return this.file;
	}
	get size(): number {
		return 0;
	}
	get mtime(): Date {
		return new Date(0);
	}
}

export class ClientVm {
	readonly id: string;
	readonly fs: {
		readFile(
			guestPath: string,
			options: { encoding: BufferEncoding; signal?: AbortSignal },
		): Promise<string>;
		readFile(guestPath: string, options?: { encoding?: null; signal?: AbortSignal }): Promise<Buffer>;
		access(guestPath: string, options?: { signal?: AbortSignal }): Promise<void>;
		stat: (guestPath: string, options?: { signal?: AbortSignal }) => Promise<ClientVmStat>;
		listDir: (guestPath: string, options?: { signal?: AbortSignal }) => Promise<string[]>;
		writeFile: (guestPath: string, content: string | Buffer, options?: { encoding?: BufferEncoding }) => Promise<void>;
		mkdir: (guestPath: string, options?: { recursive?: boolean }) => Promise<void>;
	};

	private readonly info: ParentSessionInfo;
	private readonly socketPath: string;
	private readonly onLost?: () => void;

	constructor(
		id: string,
		info: ParentSessionInfo,
		socketPath: string,
		onLost?: () => void,
	) {
		this.id = id;
		this.info = info;
		this.socketPath = socketPath;
		this.onLost = onLost;
		const execShim = async (argv: string[], signal?: AbortSignal): Promise<ClientExecResult> => {
			const proc = this.exec(argv, { signal });
			const drain = (async () => {
				for await (const _chunk of proc.output()) {
					// drained; credits are returned as frames arrive
				}
			})();
			try {
				return await proc;
			} finally {
				await drain;
			}
		};
		const assertNotMasked = (guestPath: string): void => {
			// maskedFiles may be workspace-relative ("/pi-gondolin-oci-config.yml",
			// as the parent exports them) or guest-absolute (host-identical paths);
			// match both so the mask is enforced in client mode like in own-VM mode.
			const p = posixNormalize(guestPath);
			const rel = p.startsWith(this.info.guestWorkspace)
				? p.slice(this.info.guestWorkspace.length)
				: undefined;
			if (this.info.maskedFiles.includes(p) || (rel !== undefined && this.info.maskedFiles.includes(rel))) {
				throw guestError("ENOENT", guestPath);
			}
		};

		this.fs = {
			// The single implementation serves both readFile overloads declared above.
			readFile: (async (guestPath: string, options?: { encoding?: BufferEncoding | null; signal?: AbortSignal }) => {
				assertNotMasked(guestPath);
				const mapping = guestToHost(this.info, guestPath);
				if (mapping) {
					const data = await fsp.readFile(mapping.hostPath);
					return options?.encoding ? data.toString(options.encoding) : data;
				}
				const result = await execShim(["cat", posixNormalize(guestPath)], options?.signal);
				if (result.exitCode !== 0) throw guestError("ENOENT", guestPath);
				return options?.encoding ? result.stdoutBuffer.toString(options.encoding) : result.stdoutBuffer;
			}) as ClientVm["fs"]["readFile"],
			access: async (guestPath, options) => {
				assertNotMasked(guestPath);
				const mapping = guestToHost(this.info, guestPath);
				if (mapping) {
					await fsp.access(mapping.hostPath);
					return;
				}
				const result = await execShim(["test", "-e", posixNormalize(guestPath)], options?.signal);
				if (result.exitCode !== 0) throw guestError("ENOENT", guestPath);
			},
			stat: async (guestPath, options) => {
				assertNotMasked(guestPath);
				const mapping = guestToHost(this.info, guestPath);
				if (mapping) {
					const stat = await fsp.stat(mapping.hostPath);
					return new ClientVmStat(stat.isDirectory(), stat.isFile());
				}
				const p = posixNormalize(guestPath);
				const dirProc = await execShim(["test", "-d", p], options?.signal);
				if (dirProc.exitCode === 0) return new ClientVmStat(true, false);
				const fileProc = await execShim(["test", "-f", p], options?.signal);
				if (fileProc.exitCode === 0) return new ClientVmStat(false, true);
				throw guestError("ENOENT", guestPath);
			},
			listDir: async (guestPath, options) => {
				assertNotMasked(guestPath);
				const mapping = guestToHost(this.info, guestPath);
				if (mapping) {
					const entries = await fsp.readdir(mapping.hostPath);
					return entries as string[];
				}
				const result = await execShim(["ls", "-1", "-A", posixNormalize(guestPath)], options?.signal);
				if (result.exitCode !== 0) throw guestError("ENOENT", guestPath);
				return result.stdout
					.split("\n")
					.map((line) => line.replace(/\r$/, ""))
					.filter((line) => line !== "");
			},
			writeFile: async (guestPath, content, options) => {
				assertNotMasked(guestPath);
				const mapping = guestToHost(this.info, guestPath);
				if (mapping) {
					if (mapping.mode === "ro") throw guestError("EACCES", guestPath);
					await fsp.writeFile(mapping.hostPath, content, options?.encoding ? { encoding: options.encoding } : undefined);
					return;
				}
				// Guest-only path: `cat > path` fed through stdin frames. The exec
				// protocol runs argv directly (execvpe, no shell), so the redirection
				// must go through an explicit shell -c invocation.
				const guestTarget = posixNormalize(guestPath);
				const shell = this.info.shellPath || "/bin/sh";
				const quoted = `'${guestTarget.replace(/'/g, `'\\''`)}'`;
				const proc = execOnSession(this.socketPath, [shell, "-c", `cat > ${quoted}`], {}, this.onLost);
				proc.writeStdin(content);
				proc.endStdin();
				const result = await proc;
				if (result.exitCode !== 0) throw new Error(`writeFile via exec failed (exit ${result.exitCode})`);
			},
			mkdir: async (guestPath, options) => {
				assertNotMasked(guestPath);
				const mapping = guestToHost(this.info, guestPath);
				if (mapping) {
					if (mapping.mode === "ro") throw guestError("EACCES", guestPath);
					await fsp.mkdir(mapping.hostPath, { recursive: options?.recursive ?? false });
					return;
				}
				const result = await execShim(["mkdir", ...(options?.recursive ? ["-p"] : []), posixNormalize(guestPath)]);
				if (result.exitCode !== 0) throw new Error(`mkdir via exec failed (exit ${result.exitCode})`);
			},
		};
	}

	exec(argv: string[], options: ClientExecOptions = {}): ClientExecProcess {
		return execOnSession(this.socketPath, argv, options, this.onLost);
	}

	async close(): Promise<void> {
		// Nothing to tear down: exec connections close themselves; the VM
		// itself belongs to the parent session.
	}
}

/**
 * Attach to a parent session's VM when possible.
 * Returns { vm: undefined, reason } when a fresh VM is needed; reason is
 * undefined when no parent session was advertised at all.
 */
export async function tryClientSession(
	localCwd: string,
	onLost?: () => void,
): Promise<
	{ vm: ClientVm; info: ParentSessionInfo; reason?: undefined } | { vm: undefined; info?: undefined; reason?: string }
> {
	let info = parseSessionEnv();
	if (!info) {
		// Children spawned in a fresh environment (terminal-multiplexer panes)
		// never see the exported env vars; discover the parent via the file
		// registry instead.
		info = await findParentFromRegistry(localCwd);
		if (info) {
			process.env[SESSION_ENV] = info.id;
			process.env[SESSION_INFO_ENV] = JSON.stringify(info);
		}
	}
	if (!info) return { vm: undefined, reason: undefined };
	if (!coversHostPath(info, localCwd)) {
		return {
			vm: undefined,
			reason: `cwd ${localCwd} is not covered by the parent session's mounts`,
		};
	}
	let entry;
	try {
		entry = await findSession(info.id);
	} catch (err) {
		return { vm: undefined, reason: `session lookup failed: ${err instanceof Error ? err.message : err}` };
	}
	if (!entry || !entry.alive) {
		return { vm: undefined, reason: `parent session ${info.id.slice(0, 8)} is not running` };
	}
	return { vm: new ClientVm(info.id, info, entry.socketPath, onLost), info };
}
