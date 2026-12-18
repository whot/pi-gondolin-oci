/**
 * pi-gondolin-oci — Sandbox pi coding agents inside a Gondolin micro-VM
 * whose root filesystem comes from a Dockerfile (or any OCI image).
 *
 * Subagents spawned as bare `pi` processes share the parent session's VM
 * when possible (see client-mode.ts) and boot their own VM otherwise.
 *
 * The Dockerfile is built with podman/docker on the host, then Gondolin's
 * image builder wraps the exported rootfs with its Alpine-based boot layer
 * (kernel + initramfs). The resulting guest keeps the full VM boundary of
 * Gondolin while running your distro of choice (Fedora, Debian, ...).
 *
 * The host working directory is mounted at /workspace in the guest via a
 * ShadowProvider that masks the config file from the VM.
 * File changes under /workspace write through to the host; other guest
 * filesystem changes are isolated to the VM.
 *
 * Project config is a "pi-gondolin-oci-config.yml" or
 * ".pi-gondolin-oci/config.yml" in the working directory (or any parent); the
 * closest directory wins. When none exists, the pig-style config
 * "$XDG_CONFIG_HOME/pi-gondolin-oci/<basename of cwd>.yml" is used (also
 * tried against the main repository root when cwd is a linked worktree), so a
 * bare `pi` process — e.g. a spawned subagent — configures itself without the
 * `pig` wrapper. The guest workspace defaults to the host cwd (host-identical
 * guest paths), matching `pig`. Image source, in order of precedence:
 *   1. "image" in the project config (prebuilt gondolin asset dir)
 *   2. GONDOLIN_OCI_IMAGE env var — use an existing OCI image reference
 *   3. GONDOLIN_DOCKERFILE env var — build this Dockerfile
 *   4. "oci_image" / "dockerfile" in the project config
 *   5. Dockerfile / Containerfile (or .pi/Dockerfile) in the working dir
 *   6. Gondolin's stock Alpine image (with a warning)
 *
 * Usage (development — load from local path):
 *   pi -e ~/.pi/extensions/pi-gondolin-oci
 *
 * Requirements (Fedora):
 *   - Node.js >= 22.19 for @earendil-works/gondolin
 *   - sudo dnf install podman cpio lz4 e2fsprogs
 *   - QEMU only when /dev/kvm is unavailable (gondolin uses krun otherwise)
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
	ReadonlyProvider,
	RealFSProvider,
	ShadowProvider,
	createShadowPathPredicate,
	VirtualProvider,
	VM,
} from "@earendil-works/gondolin";
import {
	ClientVm,
	type ParentSessionInfo,
	exportSessionEnv,
	registerSessionEntry,
	tryClientSession,
	unregisterSessionEntry,
} from "./client-mode.ts";
import {
	detectContainerRuntime,
	ensureOciAssets,
	parseSizeMb,
	resolveArch,
	type ContainerRuntime,
	type OciAssetsResult,
} from "./oci-build.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type BashOperations,
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
	DEFAULT_MAX_BYTES,
	type EditOperations,
	type FindOperations,
	formatSize,
	type GrepToolDetails,
	type GrepToolInput,
	type LsOperations,
	type ReadOperations,
	truncateHead,
	truncateLine,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";

// Guest path the workspace is mounted at; resolved from the
// GONDOLIN_GUEST_WORKSPACE env var, the "workspace" config key, or the host
// cwd (host-identical guest paths, matching `pig`).
let guestWorkspace = "/workspace";
const DEFAULT_GREP_LIMIT = 100;

// Project-local config file candidates, in order (searched upwards from the
// working directory; whichever exists first wins, closest directory first).
const MOUNTS_CONFIG_CANDIDATES = ["pi-gondolin-oci-config.yml", ".pi-gondolin-oci/config.yml"];

// Files masked from the VM filesystem (read from host before VM creation)
const MASKED_GUEST_FILES = [
	...MOUNTS_CONFIG_CANDIDATES.map((name) => `/${name}`),
	...(process.env.GONDOLIN_MOUNT_CONFIG?.trim()
		? [`/${path.basename(process.env.GONDOLIN_MOUNT_CONFIG.trim())}`]
		: []),
];

// Additional mounts configured via the config files (read from host before VM creation, masked from guest)
interface MountEntry {
	guestPath: string; // absolute guest path, e.g. "/mnt/data"
	hostPath: string; // absolute host path, e.g. "/home/user/data"
	mode: "ro" | "rw"; // read-only or read-write (default: "rw")
}

// Structural subset of the gondolin VM surface the tool operations use.
// Implemented by a real VM (own-VM mode) and by ClientVm (shared-session
// client mode), so both modes share the operations code unchanged.
interface SessionVm {
	readonly id: string;
	readonly fs: {
		readFile(
			filePath: string,
			options: { encoding: BufferEncoding; signal?: AbortSignal },
		): Promise<string>;
		readFile(filePath: string, options?: { encoding?: null; signal?: AbortSignal }): Promise<Buffer>;
		access(filePath: string, options?: { signal?: AbortSignal }): Promise<void>;
		stat(filePath: string, options?: { signal?: AbortSignal }): Promise<{ isDirectory(): boolean }>;
		listDir(dirPath: string, options?: { signal?: AbortSignal }): Promise<string[]>;
		writeFile(filePath: string, content: string | Buffer, options?: { encoding?: BufferEncoding }): Promise<void>;
		mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<void>;
	};
	exec(
		argv: string[],
		options: {
			cwd?: string;
			env?: Record<string, string>;
			signal?: AbortSignal;
		stdout?: "pipe";
		stderr?: "pipe";
		},
	): SessionExecProcess;
	close(): Promise<void>;
}

// Promise-like exec handle: `output()` streams chunks, awaiting yields the
// final result. Satisfied by gondolin's ExecProcess and ClientExecProcess.
interface SessionExecProcess {
	output(): AsyncIterable<{ data: Buffer }>;
	then<TResult>(
		onFulfilled: (result: { exitCode: number; stdout: string }) => TResult,
		onRejected?: (reason: unknown) => TResult,
	): Promise<TResult>;
}

let additionalMounts: MountEntry[] = [];

// Prebuilt Gondolin asset directory in use (from config `image`); undefined = not set
let activeImagePath: string | undefined;

// OCI-rootfs image in use this session; undefined = none
let activeOciImage: OciAssetsResult | undefined;

// " OCI image: ..." note for prompts/notifications, set in both VM and
// client mode
let activeImageNote = "";

// Parent session info when this session shares another session's VM
// (client mode); undefined = own VM
let clientInfo: ParentSessionInfo | undefined;

// Default mounts merged into every session, from
// $XDG_CONFIG_HOME/pi-gondolin-oci/default.yml (or ~/.config/... when
// XDG_CONFIG_HOME is unset).
const DEFAULT_MOUNTS_FILE = path.join(
	process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config"),
	"pi-gondolin-oci",
	"default.yml",
);

interface ParsedMountsConfig {
	mounts: MountEntry[];
	image?: string;
	dockerfile?: string;
	ociImage?: string;
	rootfsSize?: string;
	vmMemory?: string;
	vmCpus?: number;
	tcpHosts?: Record<string, string>;
	worktreeGitMount?: boolean;
	errors: string[];
}

async function parseMountsFile(
	filePath: string,
	options: { allowOverlap: boolean },
): Promise<ParsedMountsConfig> {
	const errors: string[] = [];
	const mounts: MountEntry[] = [];
	let image: string | undefined;
	let dockerfile: string | undefined;
	let ociImage: string | undefined;
	let rootfsSize: string | undefined;
	let vmMemory: string | undefined;
	let vmCpus: number | undefined;
	let tcpHosts: Record<string, string> | undefined;
	let worktreeGitMount: boolean | undefined;

	// The guest workspace path is resolved by the caller (loadMountsConfig)
	// before mounts are parsed; the "workspace" config key below applies on
	// top of it. The overlap checks depend on it.

	try {
		const raw = await fs.readFile(filePath, "utf8");
		let parsed: unknown;
		try {
			parsed = parseYaml(raw);
		} catch {
			errors.push(`${filePath}: invalid YAML`);
			return { mounts, errors };
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			errors.push(`${filePath}: config must be a YAML object`);
			return { mounts, errors };
		}
		const obj = parsed as Record<string, unknown>;
		const resolveFromConfig = (value: string): string => {
			if (!path.isAbsolute(value)) return path.resolve(path.dirname(filePath), value);
			return value;
		};
		const readString = (key: string): string | undefined => {
			const raw = obj[key];
			if (raw === undefined || raw === null) return undefined;
			if (typeof raw !== "string" || raw.trim() === "") {
				errors.push(`${filePath}: "${key}" must be a non-empty string`);
				return undefined;
			}
			return raw.trim();
		};

		const rawImage = readString("image");
		if (rawImage) image = resolveFromConfig(rawImage);
		const rawDockerfile = readString("dockerfile");
		if (rawDockerfile) dockerfile = resolveFromConfig(rawDockerfile);
		const rawOciImage = readString("oci_image");
		if (rawOciImage) ociImage = rawOciImage;
		rootfsSize = readString("rootfs_size");

		// VM resources: memory in qemu size syntax, cpus as positive integer.
		// Gondolin defaults to 1G/2, which is tight for large repositories.
		const rawMemory = obj.memory;
		if (rawMemory !== undefined && rawMemory !== null) {
			if (typeof rawMemory !== "string" || rawMemory.trim() === "") {
				errors.push(`${filePath}: "memory" must be a non-empty size string in qemu syntax (e.g. "4G")`);
			} else {
				vmMemory = rawMemory.trim();
			}
		}
		const rawCpus = obj.cpus;
		if (rawCpus !== undefined && rawCpus !== null) {
			if (typeof rawCpus !== "number" || !Number.isInteger(rawCpus) || rawCpus < 1) {
				errors.push(`${filePath}: "cpus" must be a positive integer`);
			} else {
				vmCpus = rawCpus;
			}
		}
		// Host-mapped TCP egress: guest host[:port] -> upstream host:port.
		// The daemon resolves and connects the upstream on the host, so the
		// guest can reach e.g. LAN hosts over ssh without host credentials.
		// Gondolin validates the entries and auto-selects per-host synthetic
		// DNS when tcp mappings are present.
		const rawTcpHosts = obj.tcp_hosts;
		if (rawTcpHosts !== undefined && rawTcpHosts !== null) {
			if (typeof rawTcpHosts !== "object" || Array.isArray(rawTcpHosts)) {
				errors.push(`${filePath}: "tcp_hosts" must be a YAML mapping (e.g. { "t450.local": "t450.local:22" })`);
			} else {
				const entries: Record<string, string> = {};
				let valid = true;
				for (const [key, value] of Object.entries(rawTcpHosts as Record<string, unknown>)) {
					if (key.trim() === "") {
						errors.push(`${filePath}: tcp_hosts keys must be non-empty hostnames`);
						valid = false;
						continue;
					}
					if (typeof value !== "string" || value.trim() === "" || !value.includes(":")) {
						errors.push(
							`${filePath}: tcp_hosts entry "${key}" must map to a non-empty "host:port" string, got ${JSON.stringify(value)}`,
						);
						valid = false;
						continue;
					}
					entries[key.trim()] = value.trim();
				}
				if (valid && Object.keys(entries).length > 0) tcpHosts = entries;
			}
		}
		const rawWorktreeGitMount = obj.worktree_git_mount;
		if (rawWorktreeGitMount !== undefined && rawWorktreeGitMount !== null) {
			if (typeof rawWorktreeGitMount !== "boolean") {
				errors.push(`${filePath}: "worktree_git_mount" must be a boolean`);
			} else {
				worktreeGitMount = rawWorktreeGitMount;
			}
		}

		const rawWorkspace = obj.workspace;
		if (rawWorkspace !== undefined && rawWorkspace !== null) {
			if (
				typeof rawWorkspace !== "string" ||
				rawWorkspace.trim() === "" ||
				!path.posix.isAbsolute(rawWorkspace.trim()) ||
				rawWorkspace.trim() === "/"
			) {
				errors.push(`${filePath}: "workspace" must be an absolute guest path (e.g. "/workspace")`);
			} else {
				guestWorkspace = toPosix(rawWorkspace.trim());
			}
		}
		const rawMounts = obj.mounts;
		if (rawMounts !== undefined && !Array.isArray(rawMounts)) {
			errors.push(`${filePath}: "mounts" must be a YAML array`);
			return { mounts, errors };
		}
		const seenGuests = new Set<string>();
		for (let i = 0; i < (rawMounts ?? []).length; i++) {
			const entry = (rawMounts as unknown[])[i];
			if (typeof entry !== "string") {
				errors.push(`${filePath}: mounts[${i}]: entry must be a string (e.g. "/host/path:/guest/path")`);
				continue;
			}
			// Parse docker-compose-like syntax: host:guest or host:guest:mode
			const parts = entry.split(":");
			if (parts.length < 2 || parts.length > 3) {
				errors.push(
					`${filePath}: mounts[${i}]: "${entry}" — expected format: host_path:guest_path or host_path:guest_path:ro`,
				);
				continue;
			}
			const [hostPath, guestPath, modePart] = parts;
			let mode: "ro" | "rw" = "rw";
			if (modePart !== undefined) {
				if (modePart !== "ro" && modePart !== "rw") {
					errors.push(
						`${filePath}: mounts[${i}]: "${entry}" — mode must be "ro" or "rw", got "${modePart}"`,
					);
					continue;
				}
				mode = modePart;
			}
			if (!path.posix.isAbsolute(guestPath)) {
				errors.push(
					`${filePath}: mounts[${i}]: "${entry}" — guest path must be absolute (e.g. "/mnt/data")`,
				);
				continue;
			}
			if (!path.isAbsolute(hostPath)) {
				errors.push(
					`${filePath}: mounts[${i}]: "${entry}" — host path must be absolute (e.g. "/home/user/data")`,
				);
				continue;
			}
			const overlapsWorkspace = guestPath === guestWorkspace || guestPath.startsWith(guestWorkspace + "/");
			if (overlapsWorkspace && !options.allowOverlap) {
				errors.push(
					`${filePath}: mounts[${i}]: "${entry}" — guest path cannot overlap with ${guestWorkspace}`,
				);
				continue;
			}
			if (overlapsWorkspace) {
				// Default mount already covered by the workspace mount; skip silently.
				continue;
			}
			if (seenGuests.has(guestPath)) {
				errors.push(`${filePath}: mounts[${i}]: "${entry}" — duplicate guest path "${guestPath}"`);
				continue;
			}
			seenGuests.add(guestPath);
			try {
				await fs.access(hostPath);
			} catch {
				errors.push(`${filePath}: mounts[${i}]: "${entry}" — host path "${hostPath}" not accessible`);
			}
			mounts.push({ guestPath: toPosix(guestPath), hostPath, mode });
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			errors.push(`${filePath}: ${(err as Error).message}`);
		}
	}
	return {
		mounts,
		errors,
		...(image !== undefined ? { image } : {}),
		...(dockerfile !== undefined ? { dockerfile } : {}),
		...(ociImage !== undefined ? { ociImage } : {}),
		...(rootfsSize !== undefined ? { rootfsSize } : {}),
		...(vmMemory !== undefined ? { vmMemory } : {}),
		...(vmCpus !== undefined ? { vmCpus } : {}),
		...(tcpHosts !== undefined ? { tcpHosts } : {}),
		...(worktreeGitMount !== undefined ? { worktreeGitMount } : {}),
	};
}

// Search the config file candidates upwards from the given directory,
// returning the first hit (closest directory wins; within a directory the
// candidates are tried in order). Returns undefined when there is none.
async function findMountsConfig(startDir: string): Promise<string | undefined> {
	let dir = path.resolve(startDir);
	for (;;) {
		for (const name of MOUNTS_CONFIG_CANDIDATES) {
			const candidate = path.join(dir, name);
			try {
				await fs.access(candidate);
				return candidate;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
				// not present here, try the next candidate
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) return undefined; // reached filesystem root
		dir = parent;
	}
}

// pig-style config lookup: "$XDG_CONFIG_HOME/pi-gondolin-oci/<basename of
// dir>.yml" (the ".yml" suffix is optional). This is what the `pig` wrapper
// selects via GONDOLIN_MOUNT_CONFIG; doing it here too means a bare `pi`
// process (e.g. a spawned subagent) gets the same config without the wrapper.
async function findDirnameConfig(dir: string): Promise<string | undefined> {
	const configDir = path.join(
		process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config"),
		"pi-gondolin-oci",
	);
	const base = path.basename(path.resolve(dir));
	if (!base || base === "/") return undefined;
	for (const name of [`${base}.yml`, base]) {
		const candidate = path.join(configDir, name);
		try {
			const stat = await fs.stat(candidate);
			if (stat.isFile()) return candidate;
		} catch {
			// not present, try the next name
		}
	}
	return undefined;
}

// Main repository root when the cwd is a linked worktree or a submodule
// (".git" is a file pointing into <main>/.git/worktrees/... or .../modules/...).
// Returns undefined for a plain repository checkout.
async function resolveMainRepoRoot(localCwd: string): Promise<string | undefined> {
	let content: string;
	try {
		const stat = await fs.lstat(path.join(localCwd, ".git"));
		if (stat.isDirectory()) return undefined;
		content = await fs.readFile(path.join(localCwd, ".git"), "utf8");
	} catch {
		return undefined;
	}
	const match = /^gitdir: (.+)$/.exec(content.trim());
	if (!match) return undefined;
	const gitdir = path.resolve(localCwd, match[1].trim());
	const marker = `${path.sep}.git${path.sep}`;
	const markerIndex = gitdir.lastIndexOf(marker);
	if (markerIndex === -1) return undefined;
	const mainGitDir = gitdir.slice(0, markerIndex + marker.length - 1);
	const mainRoot = path.dirname(mainGitDir);
	if (mainRoot === path.dirname(localCwd)) return undefined; // not a separate worktree
	return mainRoot;
}

// Auto-mount for linked git worktrees and submodules: the workspace's .git is
// a file pointing at the main repository's git directory ("gitdir: <path>",
// under <main>/.git/worktrees/<name> or <main>/.git/modules/<name>). Git
// commands in the guest follow that absolute pointer, so the main git dir is
// mounted at its host-identical guest path (read-write: commits write objects
// and refs there). Returns undefined when the workspace is a plain repository
// or has no .git.
async function detectWorktreeGitMount(localCwd: string): Promise<MountEntry | undefined> {
	const dotGitPath = path.join(localCwd, ".git");
	let content: string;
	try {
		const stat = await fs.lstat(dotGitPath);
		// Plain repository: .git is a directory inside the workspace mount.
		if (stat.isDirectory()) return undefined;
		content = await fs.readFile(dotGitPath, "utf8");
	} catch {
		return undefined;
	}
	// .git file written by git itself: "gitdir: <absolute or cwd-relative path>"
	const match = /^gitdir: (.+)$/.exec(content.trim());
	if (!match) return undefined;
	const gitdir = path.resolve(localCwd, match[1].trim());
	const marker = `${path.sep}.git${path.sep}`;
	const markerIndex = gitdir.lastIndexOf(marker);
	if (markerIndex === -1) return undefined;
	const mainGitDir = gitdir.slice(0, markerIndex + marker.length - 1);
	try {
		await fs.access(mainGitDir);
	} catch {
		return undefined;
	}
	return { guestPath: toPosix(mainGitDir), hostPath: mainGitDir, mode: "rw" };
}

export async function loadMountsConfig(
	localCwd: string,
): Promise<{
	mounts: MountEntry[];
	image: string | undefined;
	dockerfile: string | undefined;
	ociImage: string | undefined;
	rootfsSize: string | undefined;
	vmMemory: string | undefined;
	vmCpus: number | undefined;
	tcpHosts: Record<string, string> | undefined;
	worktreeGitMount: boolean;
	configPath: string;
	guestWorkspace: string;
	errors: string[];
}> {
	const errors: string[] = [];

	// Guest workspace: host-identical by default (this process's own cwd),
	// matching `pig`. GONDOLIN_GUEST_WORKSPACE is honored only when it points
	// at our own cwd — subagent children inherit the parent session's value,
	// which is wrong for any child running in a different directory. The
	// "workspace" config key (parsed below) overrides both.
	guestWorkspace = toPosix(localCwd);
	const envWorkspace = process.env.GONDOLIN_GUEST_WORKSPACE?.trim();
	if (envWorkspace && path.resolve(envWorkspace) === localCwd) {
		guestWorkspace = toPosix(envWorkspace);
	}

	// Defaults first; local config overrides defaults on guest-path collisions.
	// The default config lives at $XDG_CONFIG_HOME/pi-gondolin-oci/default.yml
	// (~/.config/pi-gondolin-oci/default.yml when unset); the per-project config
	// overrides it on guest-path collisions and wins for image sources.
	const defaults = await parseMountsFile(DEFAULT_MOUNTS_FILE, { allowOverlap: true });
	errors.push(...defaults.errors);
	let localConfigPath: string;
	// An explicit config file from the environment wins over the directory
	// search, so wrappers can select a config with a single variable.
	const envConfig = process.env.GONDOLIN_MOUNT_CONFIG?.trim();
	if (envConfig) {
		localConfigPath = path.resolve(localCwd, envConfig);
	} else {
		// Search order: project config files upwards from the cwd, then the
		// pig-style "$XDG_CONFIG_HOME/pi-gondolin-oci/<basename of dir>.yml"
		// (also tried for the main repository root when the cwd is a linked
		// worktree), so bare `pi` processes configure themselves like `pig`.
		try {
			let found = await findMountsConfig(localCwd);
			if (!found) found = await findDirnameConfig(localCwd);
			if (!found) {
				const mainRoot = await resolveMainRepoRoot(localCwd);
				if (mainRoot) found = await findDirnameConfig(mainRoot);
			}
			localConfigPath = found ?? path.join(localCwd, MOUNTS_CONFIG_CANDIDATES[0]);
		} catch (err) {
			// e.g. a config file exists but is not readable — surface it instead of
			// silently using a config from further up the tree.
			errors.push(`${localCwd}: error searching for a config file: ${(err as Error).message}`);
			localConfigPath = path.join(localCwd, MOUNTS_CONFIG_CANDIDATES[0]);
		}
	}
	const local = await parseMountsFile(localConfigPath, {
		allowOverlap: false,
	});
	errors.push(...local.errors);
	const byGuestPath = new Map<string, MountEntry>();
	for (const mount of defaults.mounts) byGuestPath.set(mount.guestPath, mount);
	for (const mount of local.mounts) byGuestPath.set(mount.guestPath, mount);
	const mounts = [...byGuestPath.values()];
	// Sort by longest guest path first so nested mounts match correctly
	mounts.sort((a, b) => b.guestPath.length - a.guestPath.length);
	return {
		mounts,
		// The local config wins for image sources; only fall back to the
		// defaults file when the local one does not set them.
		image: local.image ?? defaults.image,
		dockerfile: local.dockerfile ?? defaults.dockerfile,
		ociImage: local.ociImage ?? defaults.ociImage,
		rootfsSize: local.rootfsSize ?? defaults.rootfsSize,
		// VM resources merge the same way; the session VM picks them up with
		// the GONDOLIN_MEMORY/GONDOLIN_CPUS env vars taking precedence.
		vmMemory: local.vmMemory ?? defaults.vmMemory,
		vmCpus: local.vmCpus ?? defaults.vmCpus,
		// tcp_hosts merges per key: local entries override defaults with the
		// same guest hostname; entries from both files are kept.
		tcpHosts: {
			...(defaults.tcpHosts ?? {}),
			...(local.tcpHosts ?? {}),
		},
		worktreeGitMount: local.worktreeGitMount ?? defaults.worktreeGitMount ?? true,
		configPath: localConfigPath,
		guestWorkspace,
		errors,
	};
}

// Auto-detected Dockerfile/Containerfile candidates, in order.
const DOCKERFILE_CANDIDATES = ["Dockerfile", "Containerfile", ".pi/Dockerfile", ".pi/Containerfile"];

// Find a Dockerfile to build when nothing was configured explicitly.
async function findDockerfile(localCwd: string): Promise<string | undefined> {
	for (const name of DOCKERFILE_CANDIDATES) {
		const candidate = path.join(localCwd, name);
		try {
			const stat = await fs.stat(candidate);
			if (stat.isFile()) return candidate;
		} catch {
			// not present, keep looking
		}
	}
	return undefined;
}

// Resolve the OCI image source for this session. Precedence:
// config `image` (prebuilt assets) > GONDOLIN_OCI_IMAGE > GONDOLIN_DOCKERFILE >
// config `oci_image`/`dockerfile` > auto-detected Dockerfile in cwd.
async function resolveImageSource(
	localCwd: string,
	config: { image?: string; dockerfile?: string; ociImage?: string },
): Promise<
	| { kind: "assets"; path: string }
	| { kind: "oci-image"; ref: string }
	| { kind: "dockerfile"; path: string; contextDir?: string }
	| { kind: "none" }
> {
	if (config.image) return { kind: "assets", path: config.image };

	const envImage = process.env.GONDOLIN_OCI_IMAGE?.trim();
	if (envImage) return { kind: "oci-image", ref: envImage };

	const envDockerfile = process.env.GONDOLIN_DOCKERFILE?.trim();
	if (envDockerfile) {
		const dockerfilePath = path.resolve(localCwd, envDockerfile);
		const envContext = process.env.GONDOLIN_BUILD_CONTEXT?.trim();
		return {
			kind: "dockerfile",
			path: dockerfilePath,
			contextDir: envContext ? path.resolve(localCwd, envContext) : undefined,
		};
	}

	if (config.ociImage) return { kind: "oci-image", ref: config.ociImage };
	if (config.dockerfile) return { kind: "dockerfile", path: config.dockerfile };

	const found = await findDockerfile(localCwd);
	if (found) return { kind: "dockerfile", path: found };

	return { kind: "none" };
}

type TextToolResult<TDetails> = {
	content: Array<{ type: "text"; text: string }>;
	details: TDetails | undefined;
};

function stripAtPrefix(value: string): string {
	return value.startsWith("@") ? value.slice(1) : value;
}

function toPosix(value: string): string {
	return value.split(path.sep).join(path.posix.sep);
}

function isInsideHostPath(root: string, value: string): boolean {
	const relativePath = path.relative(root, value);
	return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function hostPathToGuest(hostRoot: string, hostPath: string, guestRoot: string): string {
	const relativePath = path.relative(hostRoot, hostPath);
	if (!isInsideHostPath(hostRoot, hostPath)) return toPosix(hostPath);
	return relativePath ? path.posix.join(guestRoot, toPosix(relativePath)) : guestRoot;
}

function toGuestPath(localCwd: string, inputPath: string): string {
	const trimmed = stripAtPrefix(inputPath.trim());
	if (!trimmed) return guestWorkspace;
	if (path.isAbsolute(trimmed)) {
		if (isInsideHostPath(localCwd, trimmed)) return hostPathToGuest(localCwd, trimmed, guestWorkspace);
		// Check additional mounts (sorted longest-first for correct nested matching)
		for (const mount of additionalMounts) {
			if (isInsideHostPath(mount.hostPath, trimmed)) {
				return hostPathToGuest(mount.hostPath, trimmed, mount.guestPath);
			}
		}
		return path.posix.resolve("/", toPosix(trimmed));
	}
	return path.posix.resolve(guestWorkspace, toPosix(trimmed));
}

function createGondolinReadOps(vm: SessionVm, localCwd: string): ReadOperations {
	return {
		readFile: async (filePath) => vm.fs.readFile(toGuestPath(localCwd, filePath)),
		access: async (filePath) => {
			await vm.fs.access(toGuestPath(localCwd, filePath));
		},
		detectImageMimeType: async (filePath) => {
			const ext = path.posix.extname(toGuestPath(localCwd, filePath)).toLowerCase();
			if (ext === ".png") return "image/png";
			if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
			if (ext === ".gif") return "image/gif";
			if (ext === ".webp") return "image/webp";
			return null;
		},
	};
}

function createGondolinWriteOps(vm: SessionVm, localCwd: string): WriteOperations {
	return {
		writeFile: async (filePath, content) => {
			await vm.fs.writeFile(toGuestPath(localCwd, filePath), content, { encoding: "utf8" });
		},
		mkdir: async (dirPath) => {
			await vm.fs.mkdir(toGuestPath(localCwd, dirPath), { recursive: true });
		},
	};
}

function createGondolinEditOps(vm: SessionVm, localCwd: string): EditOperations {
	const readOps = createGondolinReadOps(vm, localCwd);
	const writeOps = createGondolinWriteOps(vm, localCwd);
	return {
		readFile: readOps.readFile,
		writeFile: writeOps.writeFile,
		access: readOps.access,
	};
}

function createGondolinLsOps(vm: SessionVm, localCwd: string): LsOperations {
	return {
		exists: async (filePath) => {
			try {
				await vm.fs.access(toGuestPath(localCwd, filePath));
				return true;
			} catch {
				return false;
			}
		},
		stat: async (filePath) => vm.fs.stat(toGuestPath(localCwd, filePath)),
		readdir: async (dirPath) => vm.fs.listDir(toGuestPath(localCwd, dirPath)),
	};
}

async function walkGuestFiles(
	vm: SessionVm,
	root: string,
	visit: (guestPath: string, relativePath: string) => Promise<boolean>,
	signal?: AbortSignal,
): Promise<boolean> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const stat = await vm.fs.stat(root, { signal });
	if (!stat.isDirectory()) return visit(root, path.posix.basename(root));

	const walkDirectory = async (dir: string, relativeDir: string): Promise<boolean> => {
		if (signal?.aborted) throw new Error("Operation aborted");
		const entries = await vm.fs.listDir(dir, { signal });
		for (const entry of entries) {
			if (entry === ".git" || entry === "node_modules") continue;
			const guestPath = path.posix.join(dir, entry);
			const relativePath = relativeDir ? path.posix.join(relativeDir, entry) : entry;
			let entryStat: Awaited<ReturnType<SessionVm["fs"]["stat"]>>;
			try {
				entryStat = await vm.fs.stat(guestPath, { signal });
			} catch {
				continue;
			}
			if (entryStat.isDirectory()) {
				if (!(await walkDirectory(guestPath, relativePath))) return false;
			} else if (!(await visit(guestPath, relativePath))) return false;
		}
		return true;
	};

	return walkDirectory(root, "");
}

function matchesToolGlob(relativePath: string, pattern: string): boolean {
	const normalizedPattern = toPosix(pattern);
	if (normalizedPattern.includes("/")) {
		return (
			path.posix.matchesGlob(relativePath, normalizedPattern) ||
			path.posix.matchesGlob(relativePath, `**/${normalizedPattern}`)
		);
	}
	return path.posix.matchesGlob(path.posix.basename(relativePath), pattern);
}

function createGondolinFindOps(vm: SessionVm, localCwd: string): FindOperations {
	return {
		exists: async (filePath) => {
			try {
				await vm.fs.access(toGuestPath(localCwd, filePath));
				return true;
			} catch {
				return false;
			}
		},
		glob: async (pattern, cwd, options) => {
			const root = toGuestPath(localCwd, cwd);
			const results: string[] = [];
			await walkGuestFiles(vm, root, async (guestPath, relativePath) => {
				if (results.length >= options.limit) return false;
				if (matchesToolGlob(relativePath, pattern)) results.push(guestPath);
				return results.length < options.limit;
			});
			return results;
		},
	};
}

function createLineMatcher(pattern: string, literal: boolean | undefined, ignoreCase: boolean | undefined) {
	if (literal) {
		const needle = ignoreCase ? pattern.toLowerCase() : pattern;
		return (line: string) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
	}
	const regex = new RegExp(pattern, ignoreCase ? "i" : undefined);
	return (line: string) => regex.test(line);
}

function appendGrepBlock(params: {
	outputLines: string[];
	lines: string[];
	relativePath: string;
	lineIndex: number;
	contextLines: number;
}): boolean {
	let linesTruncated = false;
	const start = params.contextLines > 0 ? Math.max(0, params.lineIndex - params.contextLines) : params.lineIndex;
	const end =
		params.contextLines > 0
			? Math.min(params.lines.length - 1, params.lineIndex + params.contextLines)
			: params.lineIndex;

	for (let index = start; index <= end; index++) {
		const rawLine = params.lines[index] ?? "";
		const { text, wasTruncated } = truncateLine(rawLine.replace(/\r/g, ""));
		if (wasTruncated) linesTruncated = true;
		const separator = index === params.lineIndex ? ":" : "-";
		params.outputLines.push(`${params.relativePath}${separator}${index + 1}${separator} ${text}`);
	}
	return linesTruncated;
}

async function executeGondolinGrep(
	vm: SessionVm,
	localCwd: string,
	params: GrepToolInput,
	signal?: AbortSignal,
): Promise<TextToolResult<GrepToolDetails>> {
	const root = toGuestPath(localCwd, params.path ?? ".");
	const rootStat = await vm.fs.stat(root, { signal });
	const rootIsDirectory = rootStat.isDirectory();
	const matcher = createLineMatcher(params.pattern, params.literal, params.ignoreCase);
	const contextLines = params.context && params.context > 0 ? params.context : 0;
	const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT);
	const outputLines: string[] = [];
	const details: GrepToolDetails = {};
	let matchCount = 0;
	let matchLimitReached = false;
	let linesTruncated = false;

	await walkGuestFiles(
		vm,
		root,
		async (guestPath, relativePath) => {
			if (matchCount >= effectiveLimit) return false;
			if (params.glob && !matchesToolGlob(relativePath, params.glob)) return true;
			let content: string;
			try {
				content = await vm.fs.readFile(guestPath, { encoding: "utf8", signal });
			} catch {
				return true;
			}
			const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
			const displayPath = rootIsDirectory ? relativePath : path.posix.basename(guestPath);
			for (let index = 0; index < lines.length; index++) {
				if (signal?.aborted) throw new Error("Operation aborted");
				if (!matcher(lines[index] ?? "")) continue;
				matchCount++;
				if (appendGrepBlock({ outputLines, lines, relativePath: displayPath, lineIndex: index, contextLines })) {
					linesTruncated = true;
				}
				if (matchCount >= effectiveLimit) {
					matchLimitReached = true;
					return false;
				}
			}
			return true;
		},
		signal,
	);

	if (matchCount === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };

	const rawOutput = outputLines.join("\n");
	const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
	const notices: string[] = [];
	let output = truncation.content;

	if (matchLimitReached) {
		details.matchLimitReached = effectiveLimit;
		notices.push(`${effectiveLimit} matches limit reached`);
	}
	if (linesTruncated) {
		details.linesTruncated = true;
		notices.push("long lines truncated");
	}
	if (truncation.truncated) {
		details.truncation = truncation;
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
	}
	if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;

	return {
		content: [{ type: "text", text: output }],
		details: Object.keys(details).length > 0 ? details : undefined,
	};
}

function sanitizeEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> | undefined {
	if (!env) return undefined;
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (typeof value === "string") result[key] = value;
	}
	return result;
}

function createGondolinBashOps(vm: SessionVm, localCwd: string, shellPath: string): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			if (signal?.aborted) throw new Error("aborted");
			const guestCwd = toGuestPath(localCwd, cwd);
			const controller = new AbortController();
			const onAbort = () => controller.abort();
			signal?.addEventListener("abort", onAbort, { once: true });

			let timedOut = false;
			const timer =
				timeout && timeout > 0
					? setTimeout(() => {
							timedOut = true;
							controller.abort();
						}, timeout * 1000)
					: undefined;

			try {
				const proc = vm.exec([shellPath, "-lc", command], {
					cwd: guestCwd,
					env: sanitizeEnv(env),
					signal: controller.signal,
					stdout: "pipe",
					stderr: "pipe",
				});
				for await (const chunk of proc.output()) onData(chunk.data);
				const result = await proc;
				return { exitCode: result.exitCode };
			} catch (error) {
				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${timeout}`);
				throw error;
			} finally {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		},
	};
}

export default function (pi: ExtensionAPI) {
	const localCwd = process.cwd();
	const localRead = createReadTool(localCwd);
	const localWrite = createWriteTool(localCwd);
	const localEdit = createEditTool(localCwd);
	const localBash = createBashTool(localCwd);
	const localGrep = createGrepTool(localCwd);
	const localFind = createFindTool(localCwd);
	const localLs = createLsTool(localCwd);

	let vm: VM | ClientVm | undefined;
	let vmStarting: Promise<VM | ClientVm> | undefined;
	let shellPath = "/bin/sh";

	// Info blob this session exported for its children (own-VM mode); the
	// registry entry is removed again on shutdown.
	let ownSessionInfo: ParentSessionInfo | undefined;

	async function startVm(ctx?: ExtensionContext): Promise<VM | ClientVm> {
		// Shared-VM client mode: when spawned as a subagent, attach to the
		// parent session's VM instead of booting a fresh one. Requires a live
		// parent session and this process's cwd to be covered by the parent's
		// mounts. Host-identical guest paths keep the existing path mapping
		// working unchanged (the child's cwd is its own guest workspace root).
		const client = await tryClientSession(localCwd, () => {
			// Parent session connection dropped mid-call: reset so the next tool
			// call re-resolves (reattach if the session is still alive, otherwise
			// boot a fresh VM).
			if (vm !== undefined) {
				vm = undefined;
				ctx?.ui.notify(
					"Gondolin: lost the connection to the parent session VM; a fresh VM will start on the next tool call.",
					"warning",
				);
			}
		});
		if (client.vm && client.info) {
			const info = client.info;
			if (info.guestWorkspace !== info.hostCwd) {
				// A custom guest workspace cannot be shared: guestToHost maps guest
				// paths under info.guestWorkspace, but this child generates them
				// under its own cwd (host-identical). Fall back to a fresh VM even
				// when the child's cwd equals the parent's.
				ctx?.ui.notify(
					`Gondolin: parent session uses a custom guest workspace; starting a fresh VM for ${localCwd}.`,
					"info",
				);
			} else {
				guestWorkspace = toPosix(localCwd);
				additionalMounts = info.mounts;
				shellPath = info.shellPath;
				clientInfo = info;
				activeImageNote = info.imageNote;
				const created = client.vm;
				vm = created;
				ctx?.ui.setStatus(
					"gondolin",
					ctx.ui.theme.fg("accent", `Gondolin: ${created.id.slice(0, 8)} (shared)`),
				);
				ctx?.ui.notify(
					`Gondolin: attached to parent session VM ${info.id.slice(0, 8)}; ${localCwd} is shared.${info.imageNote}`,
					"info",
				);
				return created;
			}
		} else if (client.reason) {
			ctx?.ui.notify(`Gondolin: not sharing a parent session VM (${client.reason}); starting a fresh VM.`, "info");
		}

		ctx?.ui.setStatus("gondolin", ctx.ui.theme.fg("accent", `Gondolin: starting ${guestWorkspace}`));

		// Load additional mounts + image sources from the default config
		// ($XDG_CONFIG_HOME/pi-gondolin-oci/default.yml) and the per-project
		// config (host read, masked from guest)
		const { mounts: loadedMounts, image: configImage, dockerfile: configDockerfile, ociImage: configOciImage, rootfsSize: configRootfsSize, vmMemory: configMemory, vmCpus: configCpus, tcpHosts: configTcpHosts, worktreeGitMount, configPath, errors: mountErrors } =
			await loadMountsConfig(localCwd);
		additionalMounts = loadedMounts;
		for (const err of mountErrors) {
			ctx?.ui.notify(`Gondolin mounts config: ${err}`, "warning");
		}

		// Linked worktree or submodule: mount the main repository's git dir so
		// git commands that follow the .git pointer work in the guest. A
		// configured mount with the same guest path wins; set
		// "worktree_git_mount: false" to disable.
		if (worktreeGitMount) {
			const gitMount = await detectWorktreeGitMount(localCwd);
			if (gitMount) {
				const overlapsWorkspace =
					gitMount.guestPath === guestWorkspace || gitMount.guestPath.startsWith(guestWorkspace + "/");
				const alreadyConfigured = additionalMounts.some(
					(mount) =>
						mount.guestPath === gitMount.guestPath || mount.guestPath.startsWith(gitMount.guestPath + "/"),
				);
				if (overlapsWorkspace) {
					ctx?.ui.notify(
						`Gondolin: worktree git dir "${gitMount.hostPath}" overlaps the workspace, not mounting it.`,
						"warning",
					);
				} else if (!alreadyConfigured) {
					additionalMounts.push(gitMount);
					additionalMounts.sort((a, b) => b.guestPath.length - a.guestPath.length);
				}
			}
		}

		const imageSource = await resolveImageSource(localCwd, {
			image: configImage,
			dockerfile: configDockerfile,
			ociImage: configOciImage,
		});

		// Build mounts object: workspace (masked) + additional directories
		const mounts: Record<string, VirtualProvider> = {
			[guestWorkspace]: new ShadowProvider(new RealFSProvider(localCwd), {
				shouldShadow: createShadowPathPredicate(MASKED_GUEST_FILES),
			}),
		};
		for (const mount of additionalMounts) {
			const provider = new RealFSProvider(mount.hostPath);
			mounts[mount.guestPath] = mount.mode === "ro" ? new ReadonlyProvider(provider) : provider;
		}

		// Resolve the guest image. "assets" uses a prebuilt gondolin asset
		// directory as-is; "dockerfile"/"oci-image" go through the OCI
		// pipeline (podman/docker build + gondolin asset assembly, cached).
		let imagePath: string | undefined;
		let imageNote = "";
		switch (imageSource.kind) {
			case "assets": {
				try {
					await fs.access(path.join(imageSource.path, "manifest.json"));
					imagePath = imageSource.path;
					imageNote = ` Image: ${imagePath}.`;
				} catch {
					ctx?.ui.notify(
						`Gondolin image: "${imageSource.path}" is not a valid build output (no manifest.json). Falling back.`,
						"warning",
					);
				}
				break;
			}
			case "oci-image":
			case "dockerfile": {
				let runtime: ContainerRuntime;
				try {
					runtime = await detectContainerRuntime();
				} catch (err) {
					ctx?.ui.notify(
						`Gondolin OCI: ${err instanceof Error ? err.message : err} Falling back to the stock image.`,
						"error",
					);
					break;
				}
				// Guest rootfs size: env var > config `rootfs_size` > 2G default.
				// The ext4 asset is sparse and sessions run on a copy-on-write
				// overlay, so a generous virtual size costs little host space.
				const rootfsSizeMb = parseSizeMb(
					process.env.GONDOLIN_ROOTFS_SIZE?.trim() || configRootfsSize || "2G",
					"GONDOLIN_ROOTFS_SIZE",
				);
				const spec =
					imageSource.kind === "oci-image"
						? { imageRef: imageSource.ref, runtime, arch: resolveArch(), rootfsSizeMb }
						: {
								dockerfile: imageSource.path,
								contextDir: imageSource.contextDir,
								runtime,
								arch: resolveArch(),
								rootfsSizeMb,
							};
				try {
					if (imageSource.kind === "dockerfile") {
						try {
							await fs.access(imageSource.path);
						} catch {
							throw new Error(`Dockerfile "${imageSource.path}" not found`);
						}
					}
					const result = await ensureOciAssets(spec, (line) =>
						ctx?.ui.setStatus("gondolin", ctx.ui.theme.fg("accent", `Gondolin: ${line}`)),
					);
					activeOciImage = result;
					imagePath = result.assetDir;
					imageNote = ` OCI image: ${result.imageRef} (${result.built ? "newly built" : "cached"}).`;
				} catch (err) {
					ctx?.ui.notify(
						`Gondolin OCI image build failed, falling back to the stock image: ${
							err instanceof Error ? err.message : err
						}`,
						"error",
					);
				}
				break;
			}
			case "none": {
				ctx?.ui.notify(
					`Gondolin OCI: no Dockerfile found (looked for ${DOCKERFILE_CANDIDATES.join(", ")} in ${localCwd}) and none configured; using the stock Alpine image. Set GONDOLIN_DOCKERFILE or GONDOLIN_OCI_IMAGE, or add a Dockerfile.`,
					"warning",
				);
				break;
			}
		}

		// Track the asset directory in use for the status command (undefined = stock image)
		activeImagePath = imagePath;

		// VM resources: env var > config `memory`/`cpus` key > gondolin default
		// (1G memory, 2 cpus). Keep Gondolin's default when nothing is set.
		const memory = process.env.GONDOLIN_MEMORY?.trim() || configMemory;
		const cpus = process.env.GONDOLIN_CPUS?.trim() ? Number.parseInt(process.env.GONDOLIN_CPUS.trim(), 10) : configCpus;
		const created = await VM.create({
			sessionLabel: `pi ${path.basename(localCwd)}`,
			vfs: { mounts },
			...(imagePath ? { sandbox: { imagePath } } : {}),
			...(memory ? { memory } : {}),
			...(cpus ? { cpus } : {}),
			// Host-mapped TCP egress: the daemon (running on the host) resolves
			// and connects each upstream, the guest just connects to the mapped
			// hostname. No host ssh material is exposed to the guest.
			...(configTcpHosts && Object.keys(configTcpHosts).length > 0 ? { tcp: { hosts: configTcpHosts } } : {}),
		});
		// Gondolin intercepts guest TLS with a per-boot mitm CA that is only
		// exposed via env vars (NODE_EXTRA_CA_CERTS etc). Tools that read the
		// system trust store (git's libcurl, Go/rustls binaries, ...) then fail
		// with "self-signed certificate in certificate chain". Install the CA
		// into the guest's system trust store when it is present but not yet
		// trusted. Best-effort: distros without an update command keep working
		// through the env vars alone.
		const trustResult = await created.exec([
			"/bin/sh",
			"-c",
			`if [ -f /etc/gondolin/mitm/ca.crt ]; then
				if command -v update-ca-trust >/dev/null 2>&1; then
					cp /etc/gondolin/mitm/ca.crt /etc/pki/ca-trust/source/anchors/gondolin-mitm-ca.crt && update-ca-trust extract
				elif command -v update-ca-certificates >/dev/null 2>&1; then
					cp /etc/gondolin/mitm/ca.crt /usr/local/share/ca-certificates/gondolin-mitm-ca.crt && update-ca-certificates
				fi
			fi`,
		]);
		if (trustResult.exitCode !== 0) {
			ctx?.ui.notify(
				`Gondolin: failed to install the mitm CA into the guest trust store (exit ${trustResult.exitCode}); tools reading the system CA bundle may see TLS errors.`,
				"warning",
			);
		}

		const bashProbe = await created.exec(["/bin/sh", "-lc", "command -v bash || true"]);
		shellPath = bashProbe.stdout.trim() || "/bin/sh";
		vm = created;
		activeImageNote = imageNote;
		ctx?.ui.setStatus(
			"gondolin",
			ctx.ui.theme.fg("accent", `Gondolin: ${created.id.slice(0, 8)} (${guestWorkspace})`),
		);
		ctx?.ui.notify(`Gondolin VM ready. ${localCwd} is mounted at ${guestWorkspace}.${imageNote}`, "info");
		// Advertise this VM to spawned subagents: they inherit the environment
		// and attach as clients instead of booting their own VM. A session that
		// is itself a client keeps the root session's advertisement so
		// grandchildren attach to the same (root) VM.
		if (!clientInfo) {
			const ownInfo: ParentSessionInfo = {
				id: created.id,
				hostCwd: localCwd,
				guestWorkspace,
				mounts: additionalMounts.map((m) => ({ guestPath: m.guestPath, hostPath: m.hostPath, mode: m.mode })),
				maskedFiles: MASKED_GUEST_FILES,
				shellPath,
				imageNote,
			};
			ownSessionInfo = ownInfo;
			exportSessionEnv(ownInfo);
			// Env vars don't survive a fresh mux-pane shell; also advertise the
			// session in the file registry so spawned subagents can attach.
			await registerSessionEntry(ownInfo);
		}
		return created;
	}

	async function ensureVm(ctx?: ExtensionContext): Promise<VM | ClientVm> {
		if (vm) return vm;
		if (!vmStarting) {
			vmStarting = startVm(ctx).finally(() => {
				vmStarting = undefined;
			});
		}
		return vmStarting;
	}

	pi.on("session_start", async (_event, ctx) => {
		await ensureVm(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const activeVm = vm;
		vm = undefined;
		vmStarting = undefined;
		const registered = ownSessionInfo;
		ownSessionInfo = undefined;
		if (registered) {
			void unregisterSessionEntry(registered.id);
		}
		if (!activeVm) return;
		ctx.ui.setStatus("gondolin", ctx.ui.theme.fg("muted", "Gondolin: stopping"));
		try {
			await activeVm.close();
		} finally {
			ctx.ui.setStatus("gondolin", undefined);
		}
	});

	pi.registerCommand("gondolin", {
		description: "Show Gondolin VM status",
		handler: async (_args, ctx) => {
			const activeVm = await ensureVm(ctx);
			const lines = [
				`Gondolin VM: ${activeVm.id}${clientInfo ? " (shared with parent session)" : ""}`,
				`Host workspace: ${localCwd}`,
				`Guest workspace: ${guestWorkspace}`,
				`Image: ${activeOciImage ? `${activeOciImage.imageRef} (${activeOciImage.assetDir})` : (activeImagePath ?? "default")}`,
				`Shell: ${shellPath}`,
			];
			if (clientInfo) lines.push(`Parent session: ${clientInfo.id} (${clientInfo.hostCwd})`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerTool({
		...localRead,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createReadTool(guestWorkspace, {
				operations: createGondolinReadOps(activeVm, localCwd),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localWrite,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createWriteTool(guestWorkspace, {
				operations: createGondolinWriteOps(activeVm, localCwd),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localEdit,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createEditTool(guestWorkspace, {
				operations: createGondolinEditOps(activeVm, localCwd),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localBash,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createBashTool(guestWorkspace, {
				operations: createGondolinBashOps(activeVm, localCwd, shellPath),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localLs,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createLsTool(guestWorkspace, {
				operations: createGondolinLsOps(activeVm, localCwd),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localFind,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createFindTool(guestWorkspace, {
				operations: createGondolinFindOps(activeVm, localCwd),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localGrep,
		async execute(_id, params, signal, _onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			return executeGondolinGrep(activeVm, localCwd, params, signal);
		},
	});

	pi.on("user_bash", async (_event, ctx) => {
		const activeVm = await ensureVm(ctx);
		return { operations: createGondolinBashOps(activeVm, localCwd, shellPath) };
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const activeVm = await ensureVm(ctx);
		const localLine = `Current working directory: ${localCwd}`;
		let guestLine = `Current working directory: ${guestWorkspace} (Gondolin VM; host workspace mounted from ${localCwd})`;
		if (additionalMounts.length > 0) {
			const mountDescs = additionalMounts
				.map((m) => `${m.guestPath} (mounted from ${m.hostPath}${m.mode === "ro" ? ", read-only" : ""})`)
				.join(", ");
			guestLine += `. Additional mounts: ${mountDescs}`;
		}
		if (activeImageNote) {
			guestLine += `.${activeImageNote}`;
		}
		let systemPrompt = event.systemPrompt.includes(localLine)
			? event.systemPrompt.replace(localLine, guestLine)
			: `${event.systemPrompt}\n\n${guestLine}`;

		const imagePromptPath = "/etc/pi-gondolin-oci/AGENTS.md";
		try {
			const extra = await activeVm.fs.readFile(imagePromptPath, { encoding: "utf8" });
			if (extra.trim()) {
				systemPrompt += `\n\n${extra.trim()}`;
			}
		} catch {
			// no image-specific prompt file; nothing to add
		}
		return { systemPrompt };
	});
}
