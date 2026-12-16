// Phase 1 smoke test for the pig-fold config resolution.
// Run from the repo root:
//   node --experimental-strip-types test/phase1-config.ts
// Sets up a fake XDG config dir + project dirs and checks what
// loadMountsConfig resolves for various cwds.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadMountsConfig } from "../index.ts";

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

console.log(failures.length === 0 ? "\nALL PASS" : `\n${failures.length} FAILURES`);
process.exit(failures.length === 0 ? 0 : 1);
