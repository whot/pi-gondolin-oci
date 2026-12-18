// Phase 2 smoke test for the shared-VM client mode.
// Run from the repo root:
//   node --experimental-strip-types test/phase2-client-mode.ts
// Fakes a gondolin session IPC server on a unix socket and drives
// ClientVm (env handoff, path mapping, host-backed fs, exec protocol).

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

// The sessions dir env var must be set before gondolin's session registry is
// imported (it captures the path at module load).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pig-client-"));
process.env.GONDOLIN_SESSIONS_DIR = path.join(tmp, "sessions");
fs.mkdirSync(process.env.GONDOLIN_SESSIONS_DIR, { recursive: true });
process.env["GONDOLIN_OCI_REGISTRY_DIR"] = path.join(tmp, "registry");

const {
	ClientVm,
	SESSION_ENV,
	SESSION_INFO_ENV,
	REGISTRY_DIR_ENV,
	coversHostPath,
	exportSessionEnv,
	findParentFromRegistry,
	guestToHost,
	parseSessionEnv,
	registerSessionEntry,
	registryDir,
	tryClientSession,
	unregisterSessionEntry,
} = await import("../client-mode.ts");

const failures: string[] = [];
function check(name: string, actual: unknown, expected: unknown) {
	const pass = actual === expected;
	console.log(`${pass ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(actual)}${pass ? "" : ` (expected ${JSON.stringify(expected)})`}`);
	if (!pass) failures.push(name);
}
async function checkThrows(name: string, fn: () => Promise<unknown>, code: string) {
	try {
		await fn();
		console.log(`FAIL ${name}: did not throw`);
		failures.push(name);
	} catch (err) {
		const actual = (err as { code?: string }).code;
		const pass = actual === code;
		console.log(`${pass ? "PASS" : "FAIL"} ${name}: code ${actual}${pass ? "" : ` (expected ${code})`}`);
		if (!pass) failures.push(name);
	}
}

const toPosix = (p: string) => p.split(path.sep).join("/");

// --- fixtures -------------------------------------------------------------
const hostCwd = path.join(tmp, "repo");
const mountDir = path.join(tmp, "data");
fs.mkdirSync(hostCwd, { recursive: true });
fs.mkdirSync(mountDir, { recursive: true });
fs.writeFileSync(path.join(hostCwd, "hello.txt"), "hello world\n");
fs.mkdirSync(path.join(hostCwd, "sub"));
fs.writeFileSync(path.join(hostCwd, "sub", "nested.txt"), "nested\n");
fs.writeFileSync(path.join(hostCwd, "pi-gondolin-oci-config.yml"), "mounts: []\n");
fs.writeFileSync(path.join(mountDir, "mounted.txt"), "mounted\n");

const info = {
	id: "11111111-2222-3333-4444-555555555555",
	hostCwd,
	guestWorkspace: toPosix(hostCwd),
	mounts: [{ guestPath: "/mnt/data", hostPath: mountDir, mode: "ro" as const }],
	maskedFiles: [`${toPosix(hostCwd)}/pi-gondolin-oci-config.yml`, "/pi-gondolin-oci-config.yml"],
	shellPath: "/bin/bash",
	imageNote: " OCI image: test:latest (cached).",
};

// --- registry discovery (mux-pane children have no inherited env) ---------
check("registryDir: env override", registryDir(), path.join(tmp, "registry"));
// dead-pid entry is skipped
fs.mkdirSync(registryDir(), { recursive: true });
fs.writeFileSync(
	path.join(registryDir(), "deadbeef-0000-0000-0000-000000000000.json"),
	JSON.stringify({ info: { ...info, id: "deadbeef-0000-0000-0000-000000000000", hostCwd: path.join(tmp, "repo2") }, pid: 1, createdAt: new Date().toISOString() }),
);
check("findParentFromRegistry: dead pid skipped", await findParentFromRegistry(path.join(tmp, "repo2")), undefined);
// live entry covering cwd is found even with env vars cleared
delete process.env[SESSION_ENV];
delete process.env[SESSION_INFO_ENV];
check("findParentFromRegistry: no entry yet", await findParentFromRegistry(hostCwd), undefined);
await registerSessionEntry(info);
check("findParentFromRegistry: found", (await findParentFromRegistry(hostCwd))?.id, info.id);
check("findParentFromRegistry: subdir covered", (await findParentFromRegistry(path.join(hostCwd, "sub")))?.id, info.id);
check("findParentFromRegistry: uncovered cwd", await findParentFromRegistry(os.tmpdir()), undefined);
// custom guest workspace entries are not shareable
const customWsInfo = { ...info, id: "99999999-8888-7777-6666-555555555555", guestWorkspace: "/workspace" };
await registerSessionEntry(customWsInfo);
fs.mkdirSync(path.join(tmp, "repo-custom-ws"), { recursive: true });
fs.writeFileSync(
	path.join(registryDir(), "55555555-4444-3333-2222-111111111111.json"),
	JSON.stringify({
		info: { ...info, id: "55555555-4444-3333-2222-111111111111", hostCwd: path.join(tmp, "repo-custom-ws"), guestWorkspace: "/workspace" },
		pid: process.pid,
		createdAt: new Date().toISOString(),
	}),
);
check(
	"findParentFromRegistry: custom guest workspace skipped",
	(await findParentFromRegistry(path.join(tmp, "repo-custom-ws")))?.id,
	undefined,
);
await unregisterSessionEntry(customWsInfo.id);
fs.rmSync(path.join(registryDir(), "55555555-4444-3333-2222-111111111111.json"), { force: true });
await unregisterSessionEntry(info.id);
check("findParentFromRegistry: after unregister", await findParentFromRegistry(hostCwd), undefined);
// restore env-based state for the remaining checks below
exportSessionEnv(info);

// --- env handoff ----------------------------------------------------------
delete process.env[SESSION_ENV];
delete process.env[SESSION_INFO_ENV];
check("parseSessionEnv: absent", parseSessionEnv(), undefined);
exportSessionEnv(info);
check("parseSessionEnv: roundtrip id", parseSessionEnv()?.id, info.id);
check("parseSessionEnv: roundtrip guestWorkspace", parseSessionEnv()?.guestWorkspace, info.guestWorkspace);

// --- path mapping ---------------------------------------------------------
check("coversHostPath: cwd inside workspace", coversHostPath(info, hostCwd), true);
check(
	"coversHostPath: subdir inside workspace",
	coversHostPath(info, path.join(hostCwd, ".zdev", "worktrees", "t1")),
	true,
);
check("coversHostPath: outside", coversHostPath(info, os.tmpdir()), false);
check("coversHostPath: ro mount", coversHostPath(info, mountDir), false);

check("guestToHost: workspace root", guestToHost(info, toPosix(hostCwd))?.hostPath, hostCwd);
check(
	"guestToHost: workspace file",
	guestToHost(info, `${toPosix(hostCwd)}/sub/nested.txt`)?.hostPath,
	path.join(hostCwd, "sub", "nested.txt"),
);
check("guestToHost: mount", guestToHost(info, "/mnt/data/mounted.txt")?.hostPath, path.join(mountDir, "mounted.txt"));
check("guestToHost: guest-only", guestToHost(info, "/etc/os-release"), null);

// --- host-backed fs -------------------------------------------------------
const vmFs = new ClientVm(info.id, info, "/nonexistent.sock").fs;
check("fs.readFile utf8", await vmFs.readFile(`${toPosix(hostCwd)}/hello.txt`, { encoding: "utf8" }), "hello world\n");
check(
	"fs.readFile buffer",
	(await vmFs.readFile(`${toPosix(hostCwd)}/hello.txt`)).toString("utf8"),
	"hello world\n",
);
check(
	"fs.readFile mount",
	await vmFs.readFile("/mnt/data/mounted.txt", { encoding: "utf8" }),
	"mounted\n",
);
await checkThrows("fs.readFile masked", () => vmFs.readFile(`${toPosix(hostCwd)}/pi-gondolin-oci-config.yml`, { encoding: "utf8" }), "ENOENT");
check("fs.stat isDirectory", vmFs ? (await vmFs.stat(`${toPosix(hostCwd)}/sub`)).isDirectory() : null, true);
check("fs.stat isFile", (await vmFs.stat(`${toPosix(hostCwd)}/hello.txt`)).isFile(), true);
check("fs.listDir", (await vmFs.listDir(`${toPosix(hostCwd)}/sub`)).join(","), "nested.txt");
await vmFs.writeFile(`${toPosix(hostCwd)}/written.txt`, "written\n", { encoding: "utf8" });
check("fs.writeFile roundtrip", fs.readFileSync(path.join(hostCwd, "written.txt"), "utf8"), "written\n");
await checkThrows("fs.writeFile ro mount", () => vmFs.writeFile("/mnt/data/x.txt", "x"), "EACCES");
// the mask applies to writes and mkdir too, not just reads
await checkThrows("fs.writeFile masked", () => vmFs.writeFile(`${toPosix(hostCwd)}/pi-gondolin-oci-config.yml`, "x"), "ENOENT");
await checkThrows("fs.mkdir masked", () => vmFs.mkdir(`${toPosix(hostCwd)}/pi-gondolin-oci-config.yml`, { recursive: true }), "ENOENT");
await vmFs.mkdir(`${toPosix(hostCwd)}/newdir`, { recursive: true });
check("fs.mkdir", fs.existsSync(path.join(hostCwd, "newdir")), true);
await vmFs.access(`${toPosix(hostCwd)}/hello.txt`);
await checkThrows("fs.access missing", () => vmFs.access(`${toPosix(hostCwd)}/nope.txt`), "ENOENT");

// --- fake session IPC server ----------------------------------------------
const sessionsDir = process.env.GONDOLIN_SESSIONS_DIR!;
const sockPath = path.join(sessionsDir, `${info.id}.sock`);
fs.writeFileSync(
	path.join(sessionsDir, `${info.id}.json`),
	JSON.stringify({ id: info.id, pid: process.pid, socketPath: sockPath, createdAt: new Date().toISOString(), label: "test" }),
);

let lastShellWrite: string | undefined;
const server = net.createServer((socket) => {
	socket.on("data", (chunk) => {
		// client frames: 4-byte BE length + JSON
		let buf = Buffer.from(chunk);
		while (buf.length >= 4) {
			const len = buf.readUInt32BE(0);
			const frame = buf.subarray(4, 4 + len);
			buf = buf.subarray(4 + len);
			let message: { type: string; id: number; cmd?: string; argv?: string[] };
			try {
				message = JSON.parse(frame.toString());
			} catch {
				continue;
			}
			const sendJson = (obj: object) => {
				const payload = Buffer.from(JSON.stringify(obj));
				const header = Buffer.alloc(5);
				header.writeUInt8(0, 0);
				header.writeUInt32BE(payload.length, 1);
				socket.write(Buffer.concat([header, payload]));
			};
			const sendBinary = (tag: number, data: Buffer) => {
				const inner = Buffer.alloc(5 + data.length);
				inner.writeUInt8(tag, 0);
				inner.writeUInt32BE(message.id, 1);
				data.copy(inner, 5);
				const header = Buffer.alloc(5);
				header.writeUInt8(1, 0);
				header.writeUInt32BE(inner.length, 1);
				socket.write(Buffer.concat([header, inner]));
			};
			if (message.type === "exec") {
				const argv = [message.cmd, ...(message.argv ?? [])];
				if (argv[0] === "echo") {
					sendBinary(1, Buffer.from(`${argv.slice(1).join(" ")}\n`));
					sendBinary(2, Buffer.from("to-stderr\n"));
					sendJson({ type: "exec_response", id: message.id, exit_code: 3 });
				} else if (argv[0] === "test" && argv[1] === "-e") {
					sendJson({ type: "exec_response", id: message.id, exit_code: argv[2] === "/etc/os-release" ? 0 : 1 });
				} else if (argv[1] === "-c" && typeof argv[2] === "string" && argv[2].startsWith("cat > ")) {
					// guest-only writeFile shim: shell -c 'cat > <path>'
					lastShellWrite = argv[2];
					sendJson({ type: "exec_response", id: message.id, exit_code: 0 });
				} else {
					sendJson({ type: "error", id: message.id, code: "unknown_cmd", message: argv.join(" ") });
				}
			}
		}
	});
});
await new Promise<void>((resolve) => server.listen(sockPath, resolve));

// --- tryClientSession -------------------------------------------------------
delete process.env[SESSION_ENV];
delete process.env[SESSION_INFO_ENV];
let result = await tryClientSession(hostCwd);
check("tryClientSession: no env", result.vm, undefined);

exportSessionEnv(info);
result = await tryClientSession(os.tmpdir());
check("tryClientSession: uncovered cwd", result.vm, undefined);

const attached = await tryClientSession(hostCwd);
check("tryClientSession: attached", attached.vm !== undefined, true);
check("tryClientSession: info id", attached.info?.id, info.id);

// registry discovery also flows through tryClientSession without env vars
// (mux-pane children): the fake session is registered + socket alive by now.
delete process.env[SESSION_ENV];
delete process.env[SESSION_INFO_ENV];
await registerSessionEntry(info);
const registryAttached = await tryClientSession(hostCwd);
check("tryClientSession: registry attach", registryAttached.vm !== undefined, true);
check("tryClientSession: registry attach id", registryAttached.info?.id, info.id);
await unregisterSessionEntry(info.id);
exportSessionEnv(info);

// --- exec over the session IPC ---------------------------------------------
const clientVm = attached.vm!;
const proc = clientVm.exec(["echo", "hi", "there"]);
const chunks: string[] = [];
for await (const chunk of proc.output()) chunks.push(chunk.data.toString("utf8"));
const execResult = await proc;
check("exec output chunks", chunks.join(""), "hi there\nto-stderr\n");
check("exec stderr", execResult.stderr, "to-stderr\n");
check("exec exitCode", execResult.exitCode, 3);

const probe = await clientVm.exec(["test", "-e", "/etc/os-release"]);
check("exec exitCode 0", probe.exitCode, 0);

// guest-only writeFile goes through a shell -c 'cat > path' invocation (the
// exec protocol has no shell, so argv ["cat", ">", path] cannot work)
await clientVm.fs.writeFile("/etc/guest-write.txt", "written\n");
check("fs.writeFile guest-only shell form", lastShellWrite, `cat > '/etc/guest-write.txt'`);

// guest-only fs ops via exec shims
check("fs.access guest-only", await clientVm.fs.access("/etc/os-release").then(() => "ok", (e: Error) => e.message), "ok");
await checkThrows("fs.access guest-only missing", () => clientVm.fs.access("/etc/definitely-missing"), "ENOENT");

// abort closes the connection and rejects the pending exec
const controller = new AbortController();
const aborted = clientVm.exec(["echo", "slow"], { signal: controller.signal });
controller.abort();
await proc; // ensure earlier handles settled
try {
	await aborted;
	console.log("FAIL aborted exec: did not reject");
	failures.push("aborted exec");
} catch {
	console.log("PASS aborted exec: rejected");
}

server.close();
console.log(failures.length === 0 ? "\nALL PASS" : `\n${failures.length} FAILURES`);
process.exit(failures.length === 0 ? 0 : 1);
