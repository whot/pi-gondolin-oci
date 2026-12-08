/**
 * OCI-rootfs Gondolin guest images for pi-gondolin-oci.
 *
 * A guest image is built in two steps, both cached:
 *
 *   1. (optional) A Dockerfile is built into a local OCI image with
 *      podman/docker, tagged `pi-gondolin-oci:<spec-hash>`.
 *   2. Gondolin's `buildAssets` assembles the boot layer (Alpine kernel +
 *      initramfs) and layers the exported OCI filesystem on top as the
 *      rootfs, producing an asset directory usable as `sandbox.imagePath`.
 *
 * Asset directories live in ~/.cache/gondolin/oci/, keyed by a content hash
 * of the spec (dockerfile contents or image ref, context dir, runtime,
 * arch). Rebuilding the same spec is a cache hit unless
 * GONDOLIN_FORCE_BUILD=1 is set. Note the hash covers the Dockerfile text,
 * not the build context contents: after changing files the Dockerfile
 * COPYes, set GONDOLIN_FORCE_BUILD=1 to force a rebuild.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
	buildAssets,
	getDefaultBuildConfig,
	getDefaultArch,
	type Architecture,
} from "@earendil-works/gondolin";

const execFileAsync = promisify(execFile);

const STORE_DIR = path.join(os.homedir(), ".cache", "gondolin", "oci");

const BUILD_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_BUFFER = 64 * 1024 * 1024;

export type ContainerRuntime = "podman" | "docker";

/** What goes into an OCI-rootfs guest image. */
export interface OciImageSpec {
	/** Absolute path to a Dockerfile/Containerfile to build; mutually exclusive with imageRef. */
	dockerfile?: string;
	/** Build context directory for the Dockerfile (defaults to its directory). */
	contextDir?: string;
	/** Existing OCI image reference to use as the rootfs; mutually exclusive with dockerfile. */
	imageRef?: string;
	/** Container runtime used for build and rootfs export. */
	runtime: ContainerRuntime;
	/** Target architecture; defaults to getDefaultArch(). */
	arch?: Architecture;
}

export interface OciAssetsResult {
	/** Asset directory to pass as sandbox.imagePath. */
	assetDir: string;
	/** Whether the assets were built in this call (false = cache hit). */
	built: boolean;
	/** The OCI image reference the rootfs came from. */
	imageRef: string;
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

/**
 * Detect the container runtime: GONDOLIN_CONTAINER_RUNTIME overrides,
 * otherwise podman first (Fedora default), then docker. Throws with a
 * Fedora-oriented hint when neither is installed.
 */
export async function detectContainerRuntime(): Promise<ContainerRuntime> {
	const override = process.env.GONDOLIN_CONTAINER_RUNTIME?.trim().toLowerCase();
	if (override) {
		if (override !== "podman" && override !== "docker") {
			throw new Error(`GONDOLIN_CONTAINER_RUNTIME: must be "podman" or "docker", got "${override}"`);
		}
		return override;
	}
	for (const runtime of ["podman", "docker"] as const) {
		try {
			await execFileAsync(runtime, ["--version"]);
			return runtime;
		} catch {
			// not installed, try the next
		}
	}
	throw new Error(
		"no container runtime found: install podman (e.g. `sudo dnf install podman`) or docker, or set GONDOLIN_CONTAINER_RUNTIME",
	);
}

/** Resolve the target architecture: GONDOLIN_ARCH overrides, else gondolin's default. */
export function resolveArch(): Architecture {
	const override = process.env.GONDOLIN_ARCH?.trim();
	if (override) {
		if (override !== "x86_64" && override !== "aarch64") {
			throw new Error(`GONDOLIN_ARCH: must be "x86_64" or "aarch64", got "${override}"`);
		}
		return override;
	}
	return getDefaultArch();
}

function ociPlatform(arch: string): string {
	return arch === "aarch64" ? "linux/arm64" : "linux/amd64";
}

function specHash(spec: OciImageSpec, dockerfileContents: string): string {
	const canonical = JSON.stringify({
		dockerfile: spec.dockerfile ? { path: spec.dockerfile, contents: dockerfileContents } : undefined,
		contextDir: spec.contextDir,
		imageRef: spec.imageRef,
		runtime: spec.runtime,
		arch: spec.arch,
	});
	return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

async function imageExists(runtime: ContainerRuntime, ref: string): Promise<boolean> {
	try {
		await execFileAsync(runtime, ["image", "inspect", ref]);
		return true;
	} catch {
		return false;
	}
}

function tailOf(text: string, lines = 25): string {
	return text
		.trim()
		.split("\n")
		.slice(-lines)
		.join("\n");
}

/**
 * Add owner read/write (and execute on directories) below `root`, ignoring
 * errors (best effort). Needed because extracted OCI rootfs trees can contain
 * read-only directories (e.g. Fedora's /etc/pki/ca-trust/extracted), which
 * make plain `rm -r` fail with EACCES.
 */
async function chmodRecursiveWritable(root: string): Promise<void> {
	let entries: import("node:fs").Dirent[];
	try {
		entries = await fs.readdir(root, { withFileTypes: true });
	} catch {
		return;
	}
	try {
		await fs.chmod(root, 0o700);
	} catch {
		// best effort
	}
	for (const entry of entries) {
		const entryPath = path.join(root, entry.name);
		try {
			if (entry.isDirectory()) {
				await chmodRecursiveWritable(entryPath);
			} else {
				await fs.chmod(entryPath, 0o600);
			}
		} catch {
			// best effort
		}
	}
}

/**
 * Remove a directory tree that may contain read-only directories or files
 * (typical for extracted OCI rootfs trees). Retries with permissions fixed
 * up when the plain remove fails.
 */
async function rmWithPerms(dir: string): Promise<void> {
	try {
		await fs.rm(dir, { recursive: true, force: true });
		return;
	} catch {
		// fall through to the permission fixup
	}
	await chmodRecursiveWritable(dir);
	await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/** Build the Dockerfile into a local OCI image and return its reference. */
async function buildOciImage(
	spec: OciImageSpec,
	tag: string,
	log: (line: string) => void,
): Promise<string> {
	if (!spec.dockerfile) throw new Error("buildOciImage: spec.dockerfile is required");
	const contextDir = spec.contextDir ?? path.dirname(spec.dockerfile);
	const args = ["build", "--tag", tag];
	if (spec.arch && spec.arch !== getDefaultArch()) {
		// Cross-architecture builds need an explicit platform.
		args.push("--platform", ociPlatform(spec.arch));
	}
	args.push("--file", spec.dockerfile, contextDir);
	log(`building ${path.basename(spec.dockerfile)} with ${spec.runtime} (tag ${tag})`);
	try {
		const { stdout, stderr } = await execFileAsync(spec.runtime, args, {
			timeout: BUILD_TIMEOUT_MS,
			maxBuffer: MAX_BUFFER,
		});
		// Layer progress goes to stderr on docker, stdout on podman; surface a short tail.
		const tail = tailOf(`${stdout}\n${stderr}`, 5);
		if (tail) log(tail);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new Error(`${spec.runtime} build failed:\n${tailOf(detail)}`);
	}
	return tag;
}

/**
 * Ensure Gondolin guest assets for `spec` exist (building them when needed)
 * and return their directory. Cached by spec hash; GONDOLIN_FORCE_BUILD=1
 * bypasses both the asset cache and the OCI image cache.
 */
export async function ensureOciAssets(
	spec: OciImageSpec,
	log: (line: string) => void,
): Promise<OciAssetsResult> {
	if (spec.dockerfile && spec.imageRef) {
		throw new Error("OciImageSpec: dockerfile and imageRef are mutually exclusive");
	}
	if (!spec.dockerfile && !spec.imageRef) {
		throw new Error("OciImageSpec: one of dockerfile or imageRef is required");
	}

	const arch = spec.arch ?? resolveArch();
	const effectiveSpec: OciImageSpec = { ...spec, arch };
	const dockerfileContents = spec.dockerfile ? await fs.readFile(spec.dockerfile, "utf8") : "";
	const id = specHash(effectiveSpec, dockerfileContents);
	const assetDir = path.join(STORE_DIR, `assets-${id}`);
	const force = process.env.GONDOLIN_FORCE_BUILD === "1" || process.env.GONDOLIN_FORCE_BUILD === "true";

	if (!force && (await fileExists(path.join(assetDir, "manifest.json")))) {
		const imageRef = spec.imageRef ?? `pi-gondolin-oci:${id}`;
		log(`using cached image ${imageRef}`);
		return { assetDir, built: false, imageRef };
	}

	let imageRef: string;
	let pullPolicy: "never" | "if-not-present";
	if (spec.imageRef) {
		// External reference: let gondolin pull it when missing locally.
		imageRef = spec.imageRef;
		pullPolicy = "if-not-present";
	} else {
		const tag = `pi-gondolin-oci:${id}`;
		if (force || !(await imageExists(spec.runtime, tag))) {
			imageRef = await buildOciImage(effectiveSpec, tag, log);
		} else {
			imageRef = tag;
			log(`using existing ${spec.runtime} image ${tag}`);
		}
		// Built locally by us; never attempt a registry pull.
		pullPolicy = "never";
	}

	log("assembling gondolin boot assets (kernel + initramfs + OCI rootfs)");
	const config = getDefaultBuildConfig();
	config.arch = arch;
	config.oci = { image: imageRef, runtime: spec.runtime, pullPolicy };
	// Use our own work directory: gondolin's own cleanup (fs.rmSync on the
	// temp dir) fails with EACCES on OCI rootfs trees containing read-only
	// directories (e.g. Fedora's /etc/pki/ca-trust). With an explicit workDir
	// gondolin leaves cleanup to us, and rmWithPerms handles the permissions.
	const workDir = path.join(STORE_DIR, `work-${id}-${Date.now()}`);
	await fs.mkdir(workDir, { recursive: true });
	try {
		const { outputDir } = await buildAssets(config, { outputDir: assetDir, workDir });
		log(`guest image ready: ${outputDir}`);
		return { assetDir: outputDir, built: true, imageRef };
	} finally {
		await rmWithPerms(workDir).catch(() => {});
	}
}
