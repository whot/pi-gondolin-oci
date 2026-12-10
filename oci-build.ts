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
 * Asset directories live in ~/.cache/gondolin/pi-gondolin-oci/, keyed by a content hash
 * of the spec (dockerfile contents or image ref, context dir, runtime,
 * arch). Rebuilding the same spec is a cache hit unless
 * GONDOLIN_FORCE_BUILD=1 is set. Note the hash covers the Dockerfile text,
 * not the build context contents: after changing files the Dockerfile
 * COPYes, set GONDOLIN_FORCE_BUILD=1 to force a rebuild.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import {
	getDefaultBuildConfig,
	serializeBuildConfig,
	verifyAssets,
	type Architecture,
} from "@earendil-works/gondolin";

const execFileAsync = promisify(execFile);

const STORE_DIR = path.join(os.homedir(), ".cache", "gondolin", "pi-gondolin-oci");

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
	/** Rootfs image size in MB (virtual; the ext4 is sparse and the runtime
	 *  overlay is copy-on-write, so this costs little host disk space). */
	rootfsSizeMb?: number;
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
	return process.arch === "arm64" ? "aarch64" : "x86_64";
}

function ociPlatform(arch: string): string {
	return arch === "aarch64" ? "linux/arm64" : "linux/amd64";
}

/**
 * Parse a size string ("512M", "2G", "8192") into MB. Returns undefined for
 * empty input; throws for anything unparseable.
 */
export function parseSizeMb(value: string, what: string): number | undefined {
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	const match = /^([0-9]+)([KkMmGgTt])?B?$/.exec(trimmed);
	if (!match) throw new Error(`${what}: cannot parse size "${trimmed}" (expected e.g. "512M" or "2G")`);
	const number = Number.parseInt(match[1]!, 10);
	const unit = (match[2] ?? "M").toLowerCase();
	const multiplier = unit === "k" ? 1 / 1024 : unit === "m" ? 1 : unit === "g" ? 1024 : 1024 * 1024;
	return Math.max(1, Math.round(number * multiplier));
}

function specHash(spec: OciImageSpec, dockerfileContents: string): string {
	const canonical = JSON.stringify({
		dockerfile: spec.dockerfile ? { path: spec.dockerfile, contents: dockerfileContents } : undefined,
		contextDir: spec.contextDir,
		imageRef: spec.imageRef,
		runtime: spec.runtime,
		arch: spec.arch,
		rootfsSizeMb: spec.rootfsSizeMb,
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
 * Re-sparsify a (mostly zero) file such as the built rootfs.ext4. gondolin's
 * asset copy materializes the holes mke2fs leaves (inode tables zero-filled
 * by lazy_itable_init=0), so a multi-GB rootfs would occupy its full logical
 * size in the host cache. GNU cp --sparse=always restores the holes; the
 * file contents (and thus the manifest checksums) are unchanged.
 */
async function sparsifyFile(filePath: string, log: (line: string) => void): Promise<void> {
	const tmpPath = `${filePath}.sparse`;
	try {
		const hashBefore = await hashFile(filePath);
		await execFileAsync("cp", ["--sparse=always", filePath, tmpPath]);
		// Content guard: only swap in the sparse copy when it hashes identically.
		if ((await hashFile(tmpPath)) !== hashBefore) {
			await fs.rm(tmpPath, { force: true });
			log(`warning: sparsifying ${path.basename(filePath)} changed its content; keeping the original`);
			return;
		}
		await fs.rename(tmpPath, filePath);
	} catch (err) {
		await fs.rm(tmpPath, { force: true });
		log(`warning: could not sparsify ${path.basename(filePath)}: ${err instanceof Error ? err.message : err}`);
	}
}

/** Streaming SHA-256 of a file. */
async function hashFile(filePath: string): Promise<string> {
	const { createHash } = await import("node:crypto");
	const { createReadStream } = await import("node:fs");
	return await new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		const stream = createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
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
	if (spec.arch && spec.arch !== resolveArch()) {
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
 * Locate the gondolin CLI (dist/bin/gondolin.js) of the installed package.
 *
 * The build must run in a separate Node process: pi loads extensions
 * through jiti, which can break gondolin's in-process detection of its own
 * package version (used to resolve the prebuilt sandbox helper binaries),
 * yielding "gondolin:0.0.0 not found in registry". The CLI runs as plain
 * native ESM and resolves everything correctly.
 */
function resolveGondolinCli(): string {
	const explicit = process.env.GONDOLIN_CLI_PATH?.trim();
	if (explicit) {
		if (fsSync.existsSync(explicit)) return explicit;
		throw new Error(`GONDOLIN_CLI_PATH: "${explicit}" does not exist`);
	}
	try {
		const req = createRequire(import.meta.url);
		const pkgJson = req.resolve("@earendil-works/gondolin/package.json");
		const cli = path.join(path.dirname(pkgJson), "dist", "bin", "gondolin.js");
		if (fsSync.existsSync(cli)) return cli;
	} catch {
		// fall through to the error below
	}
	throw new Error(
		"could not locate the gondolin CLI — run `npm install` in the pi-gondolin-oci extension directory, or set GONDOLIN_CLI_PATH to the gondolin CLI script",
	);
}

/**
 * Runtime-patch our pinned gondolin copy (0.14.0) for OCI builds from
 * distros with read-only directories (Fedora). Both bugs are upstream:
 *
 *  1. dist/src/alpine/rootfs.js: hardenExtractedRootfs() rewrites absolute
 *     symlinks as relative, but Fedora's ca-trust directory-hash holds them
 *     inside mode-0555 directories, so unlinkSync fails with EACCES. Fix:
 *     make the parent dir writable around the unlink/relink, restore after.
 *
 *  2. dist/src/build/index.js: the temp workdir cleanup rmSync fails with
 *     EACCES on read-only directories. Fix: retry after chmod u+rwX.
 *
 *  3. dist/src/alpine/oci.js: distros that keep /usr read-only (Fedora:
 *     mode 0555) break every build step writing into the extracted tree
 *     (sandbox helper copies, /init, /boot removal), and mode-0000 files
 *     like /etc/gshadow keep mke2fs from reading them. Fix: chmod -R u+rw
 *     the extracted rootfs right after tar extraction.
 *
 * Patches are idempotent (skipped when the marker is present) and reapply
 * automatically after `npm install`.
 */
const GONDOLIN_PATCH_MARKER = "pi-gondolin-oci patch";

/**
 * Patches applied to the pinned gondolin copy (0.14.0) for OCI builds from
 * distros with restricted file modes (Fedora hits all of these):
 *
 *  1. dist/src/alpine/rootfs.js: hardenExtractedRootfs() rewrites absolute
 *     symlinks as relative, but Fedora's ca-trust directory-hash holds them
 *     inside mode-0555 directories, so unlinkSync fails with EACCES. Fix:
 *     make the parent dir writable around the unlink/relink, restore after.
 *
 *  2. dist/src/build/index.js: the temp workdir cleanup rmSync fails with
 *     EACCES on read-only directories. Fix: retry after chmod u+rwX.
 *
 *  3. dist/src/alpine/oci.js: distros that keep /usr read-only (Fedora:
 *     mode 0555) break every build step writing into the extracted tree
 *     (sandbox helper copies, /init, /boot removal), and mode-0000 files
 *     like /etc/gshadow keep mke2fs from reading them. Fix: chmod -R u+rw
 *     the extracted rootfs right after tar extraction.
 */
const GONDOLIN_PATCH_TARGETS: Array<{ file: string; find: string; replace: string }> = [
	{
		file: "alpine/rootfs.js",
		find: '        fs.unlinkSync(linkPath);\n        fs.symlinkSync(normalizedTarget || ".", linkPath);',
		replace:
			'        /* pi-gondolin-oci patch: parent dir can be read-only (Fedora ca-trust) */\n' +
			'        const __parent = path.dirname(linkPath);\n' +
			'        const __mode = fs.statSync(__parent).mode & 0o777;\n' +
			'        fs.chmodSync(__parent, __mode | 0o200);\n' +
			'        fs.unlinkSync(linkPath);\n' +
			'        fs.symlinkSync(normalizedTarget || ".", linkPath);\n' +
			'        fs.chmodSync(__parent, __mode);',
	},
	{
		file: "alpine/oci.js",
		find:
			'        execFileSync("tar", ["-xf", tarPath, "-C", destDir], {\n' +
			'            stdio: ["ignore", "pipe", "pipe"],\n' +
			'            encoding: "utf8",\n' +
			'        });\n' +
			'        return;',
		replace:
			'        execFileSync("tar", ["-xf", tarPath, "-C", destDir], {\n' +
			'            stdio: ["ignore", "pipe", "pipe"],\n' +
			'            encoding: "utf8",\n' +
			'        });\n' +
			'        /* pi-gondolin-oci patch: distros with restricted modes break later\n' +
			'           build steps — read-only directories (Fedora keeps /usr at 0555)\n' +
			'           block writes into the tree, and mode-0000 files like /etc/gshadow\n' +
			'           block mke2fs from reading them; make everything owner-rw. */\n' +
			'        execFileSync("chmod", ["-R", "u+rw", destDir], { stdio: "ignore" });\n' +
			'        return;',
	},
	{
		file: "build/index.js",
		find: '            fs.rmSync(workDir, { recursive: true, force: true });',
		replace:
			'            /* pi-gondolin-oci patch: tolerate read-only dirs in the workdir */\n' +
			'            try { fs.rmSync(workDir, { recursive: true, force: true }); }\n' +
			'            catch { (function chmodW(p) {\n' +
			'                try { fs.chmodSync(p, (fs.statSync(p).mode & 0o777) | 0o300); } catch {}\n' +
			'                try { for (const e of fs.readdirSync(p, { withFileTypes: true })) {\n' +
			'                    const ep = p + "/" + e.name;\n' +
			'                    if (e.isDirectory()) chmodW(ep);\n' +
			'                    else { try { fs.chmodSync(ep, (fs.statSync(ep).mode & 0o777) | 0o200); } catch {} }\n' +
			'                } } catch {}\n' +
			'            })(workDir);\n' +
			'            try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}\n' +
			'            }',
	},
];

/**
 * Apply GONDOLIN_PATCH_TARGETS to the pinned gondolin copy, upgrading
 * patches from older extension versions when present. The first time a
 * file is patched, a pristine copy is kept next to it
 * (`<file>.pi-gondolin-orig`); later runs restore from that backup before
 * applying the current patches, so patch updates replace older ones.
 */
async function patchGondolinDist(pkgDir: string, log: (line: string) => void): Promise<void> {
	for (const target of GONDOLIN_PATCH_TARGETS) {
		const filePath = path.join(pkgDir, "dist", "src", target.file);
		const backupPath = `${filePath}.pi-gondolin-orig`;
		let pristine: string;
		let current: string;
		try {
			current = await fs.readFile(filePath, "utf8");
		} catch {
			log(`warning: cannot read ${path.basename(target.file)}; skipping gondolin patch`);
			continue;
		}
		if (await fileExists(backupPath)) {
			// A previous run patched (and backed up) this file: restore the
			// pristine content so patch updates replace older versions.
			pristine = await fs.readFile(backupPath, "utf8");
		} else if (current.includes(GONDOLIN_PATCH_MARKER)) {
			// Patched by an older extension version that kept no backup.
			log(
				`warning: ${path.basename(target.file)} carries an old pi-gondolin-oci patch without a backup; run \'npm ci\' in the extension directory to reset it`,
			);
			continue;
		} else {
			pristine = current;
			await fs.writeFile(backupPath, pristine, "utf8");
		}
		if (!pristine.includes(target.find)) {
			log(`warning: patch site not found in ${path.basename(target.file)}; gondolin may have been updated`);
			continue;
		}
		const patched = pristine.replace(target.find, target.replace);
		if (patched === current) continue; // already at the current patch version
		await fs.writeFile(filePath, patched, "utf8");
		log(`patched ${path.relative(pkgDir, target.file)} (restricted-mode rootfs fix)`);
	}
}

async function runGondolinBuild(
	configPath: string,
	outputDir: string,
	log: (line: string) => void,
): Promise<{ ok: boolean; output: string }> {
	const cli = resolveGondolinCli();
	// Apply the Fedora read-only-directory fixes to our pinned gondolin copy
	// before running the build (idempotent; see patchGondolinDist).
	await patchGondolinDist(path.resolve(cli, "..", "..", ".."), log);
	// Our own TMPDIR: gondolin's build creates a gondolin-build-* workdir
	// there, and its own cleanup can fail with EACCES on OCI rootfs trees
	// with read-only directories (e.g. Fedora). We clean it up ourselves.
	const tmpDir = path.join(STORE_DIR, `tmp-${Date.now()}`);
	await fs.mkdir(tmpDir, { recursive: true });
	let output = "";
	let ok = false;
	try {
		const proc = execFile(
			process.execPath,
			[cli, "build", "--config", configPath, "--output", outputDir],
			{
				env: { ...process.env, TMPDIR: tmpDir },
				timeout: BUILD_TIMEOUT_MS,
				maxBuffer: MAX_BUFFER,
			},
		);
		proc.stdout?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			output += text;
			for (const line of text.split("\n")) {
				const trimmed = line.trim();
				if (trimmed) log(trimmed);
			}
		});
		proc.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			output += text;
			for (const line of text.split("\n")) {
				const trimmed = line.trim();
				if (trimmed) log(trimmed);
			}
		});
		const closePromise = new Promise<number | null>((resolve) => {
			proc.on("close", (code) => resolve(code));
		});
		const exitCode = await closePromise;
		ok = exitCode === 0;
	} finally {
		await rmWithPerms(tmpDir).catch(() => {});
	}
	return { ok, output };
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
	if (spec.rootfsSizeMb) {
		config.rootfs = { ...(config.rootfs ?? {}), sizeMb: spec.rootfsSizeMb };
	}
	// The build runs as a gondolin CLI subprocess (see runGondolinBuild):
	// pi's jiti extension loader breaks gondolin's in-process package-version
	// detection, which the sandbox-helper resolution depends on.
	const configPath = path.join(STORE_DIR, `build-config-${id}.json`);
	await fs.mkdir(STORE_DIR, { recursive: true });
	await fs.writeFile(configPath, serializeBuildConfig(config), "utf8");
	const { ok, output } = await runGondolinBuild(configPath, assetDir, log);
	if (!ok) {
		// gondolin's build can fail during temp-dir cleanup (EACCES on
		// read-only directories in the extracted rootfs) *after* the assets
		// were written. Accept the result when the output verifies.
		const manifestExists = await fileExists(path.join(assetDir, "manifest.json"));
		if (!manifestExists) {
			throw new Error(`gondolin build failed:\n${tailOf(output)}`);
		}
		log("build reported an error after writing assets; verifying output");
		if (!verifyAssets(assetDir)) {
			throw new Error(`gondolin build failed and output did not verify:\n${tailOf(output)}`);
		}
		log("assets verified; ignoring the build's cleanup error");
	}
	// Restore the holes mke2fs left (the asset copy materializes them), so a
	// large rootfsSizeMb costs only its actual data on the host.
	await sparsifyFile(path.join(assetDir, "rootfs.ext4"), log);
	log(`guest image ready: ${assetDir}`);
	return { assetDir, built: true, imageRef };
}
