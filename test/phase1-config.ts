// Phase 1 smoke test for the pig-fold config resolution.
// Run from the repo root:
//   node --experimental-strip-types test/phase1-config.ts
// Sets up a fake XDG config dir + project dirs and checks what
// loadMountsConfig resolves for various cwds.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const failures: string[] = [];
function check(name: string, actual: unknown, expected: unknown) {
	const pass = actual === expected;
	console.log(`${pass ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(actual)}${pass ? "" : ` (expected ${JSON.stringify(expected)})`}`);
	if (!pass) failures.push(name);
}

// --- fixture setup -------------------------------------------------------
const xdg = fs.mkdtempSync(path.join(os.tmpdir(), "pig-xdg-"));
const configDir = path.join(xdg, "pi-gondolin-oci");
fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(path.join(configDir, "default.yml"), "memory: 1G\nmounts: []\n");
fs.writeFileSync(path.join(configDir, "myproj.yml"), "dockerfile: ./Dockerfile\nmounts: []\n");
fs.writeFileSync(path.join(configDir, "otherproj.yml"), "oci_image: fedora:42\nmounts: []\n");
process.env.XDG_CONFIG_HOME = xdg;
// Import after XDG_CONFIG_HOME is set: the module resolves the default
// config path at load time, so a hoisted static import would read the real
// home directory instead of the fixture.
const { loadMountsConfig } = (await import("../index.ts")) as typeof import("../index.ts");

const projects = fs.mkdtempSync(path.join(os.tmpdir(), "pig-projects-"));

// project with a project-local config
const withLocal = path.join(projects, "withlocal");
fs.mkdirSync(withLocal, { recursive: true });
fs.writeFileSync(path.join(withLocal, "pi-gondolin-oci-config.yml"), "memory: 2G\nmounts: []\n");

// project relying on dirname config
const myproj = path.join(projects, "myproj");
fs.mkdirSync(myproj, { recursive: true });

// project with nothing
const bare = path.join(projects, "bareproj");
fs.mkdirSync(bare, { recursive: true });

// --- cases --------------------------------------------------------------
delete process.env.GONDOLIN_MOUNT_CONFIG;
delete process.env.GONDOLIN_GUEST_WORKSPACE;

// 1. dirname config found for cwd
let r = await loadMountsConfig(myproj);
check("dirname config selected", r.configPath, path.join(configDir, "myproj.yml"));
check("host-identical workspace", r.guestWorkspace, myproj.split(path.sep).join("/"));

// 2. project-local config wins over dirname config (dir named myproj2 with local config)
const myproj2 = path.join(projects, "myproj2");
fs.mkdirSync(myproj2, { recursive: true });
fs.writeFileSync(path.join(myproj2, "pi-gondolin-oci-config.yml"), "memory: 3G\nmounts: []\n");
fs.writeFileSync(path.join(configDir, "myproj2.yml"), "memory: 4G\nmounts: []\n");
r = await loadMountsConfig(myproj2);
check("project config wins", r.configPath, path.join(myproj2, "pi-gondolin-oci-config.yml"));

// 3. no config anywhere: falls back to cwd candidate, default guest workspace
r = await loadMountsConfig(bare);
check("no config: cwd candidate", r.configPath, path.join(bare, "pi-gondolin-oci-config.yml"));
check("no config: workspace = cwd", r.guestWorkspace, bare.split(path.sep).join("/"));

// 4. inherited GONDOLIN_GUEST_WORKSPACE pointing elsewhere is ignored
process.env.GONDOLIN_GUEST_WORKSPACE = "/somewhere/else";
r = await loadMountsConfig(myproj);
check("stale env workspace ignored", r.guestWorkspace, myproj.split(path.sep).join("/"));

// 5. env var matching cwd is honored
process.env.GONDOLIN_GUEST_WORKSPACE = myproj;
r = await loadMountsConfig(myproj);
check("matching env workspace honored", r.guestWorkspace, myproj.split(path.sep).join("/"));

// 6. explicit GONDOLIN_MOUNT_CONFIG wins
process.env.GONDOLIN_MOUNT_CONFIG = path.join(configDir, "otherproj.yml");
r = await loadMountsConfig(myproj);
check("explicit env config wins", r.configPath, path.join(configDir, "otherproj.yml"));
delete process.env.GONDOLIN_MOUNT_CONFIG;
delete process.env.GONDOLIN_GUEST_WORKSPACE;

// 7. linked worktree of myproj: main-repo dirname config applies
const mainRepo = path.join(projects, "myproj");
fs.mkdirSync(path.join(mainRepo, ".git"), { recursive: true }); // fake plain repo
const wtRoot = path.join(projects, "worktrees");
fs.mkdirSync(wtRoot, { recursive: true });
const wt = path.join(wtRoot, "task-1");
fs.mkdirSync(wt, { recursive: true });
fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${mainRepo}/.git/worktrees/task-1\n`);
fs.mkdirSync(path.join(mainRepo, ".git", "worktrees", "task-1"), { recursive: true });
r = await loadMountsConfig(wt);
check("worktree uses main-repo dirname config", r.configPath, path.join(configDir, "myproj.yml"));
check("worktree workspace = worktree cwd", r.guestWorkspace, wt.split(path.sep).join("/"));

// 8. tcp_hosts: parsed from local config, merged over defaults per key
fs.writeFileSync(path.join(configDir, "default.yml"), "memory: 1G\nmounts: []\ntcp_hosts:\n  default.local: default.local:22\n  shared.local: from-default:22\n");
fs.writeFileSync(
	path.join(withLocal, "pi-gondolin-oci-config.yml"),
	"memory: 2G\nmounts: []\ntcp_hosts:\n  t450.local: t450.local:22\n  shared.local: from-local:2200\n",
);
r = await loadMountsConfig(withLocal);
check("tcp_hosts local entry", r.tcpHosts?.["t450.local"], "t450.local:22");
check("tcp_hosts default entry kept", r.tcpHosts?.["default.local"], "default.local:22");
check("tcp_hosts local overrides default", r.tcpHosts?.["shared.local"], "from-local:2200");

// 9. invalid tcp_hosts values are rejected with an error
fs.writeFileSync(
	path.join(withLocal, "pi-gondolin-oci-config.yml"),
	"memory: 2G\nmounts: []\ntcp_hosts:\n  bad.local: no-port-here\n",
);
r = await loadMountsConfig(withLocal);
check("invalid tcp_hosts reported", r.errors.some((e) => e.includes("tcp_hosts entry \"bad.local\"")), true);
check("invalid tcp_hosts dropped", r.tcpHosts?.["bad.local"], undefined);

// 10. no tcp_hosts key anywhere: undefined entries, empty merged map
fs.writeFileSync(path.join(configDir, "default.yml"), "memory: 1G\nmounts: []\n");
r = await loadMountsConfig(bare);
check("no tcp_hosts: empty map", Object.keys(r.tcpHosts ?? {}).length, 0);

console.log(failures.length === 0 ? "\nALL PASS" : `\n${failures.length} FAILURES`);
process.exit(failures.length === 0 ? 0 : 1);
