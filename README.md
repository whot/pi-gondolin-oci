# pi-gondolin-oci

Sandbox pi coding agents inside a [Gondolin](https://github.com/earendil-works/gondolin)
micro-VM whose **root filesystem comes from a Dockerfile** (or any OCI image),
while keeping the full VM boundary.

The Dockerfile is built with podman/docker on the host. Gondolin's image
builder then wraps the exported rootfs with its Alpine-based boot layer
(kernel + initramfs), producing a guest that runs your distro of choice
(Fedora, Debian, ...) inside a real micro-VM. All pi built-in tools
(`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) and user `!`
commands execute inside the VM; the host working directory is mounted at
(by default) `/workspace` and writes through to the host.

Based on [pi-gondolin-mount](https://github.com/abobco/pi-gondolin-mount).

## Requirements (Fedora)

```bash
sudo dnf install podman cpio lz4 e2fsprogs nodejs
```

- **podman** (or docker): builds the Dockerfile and exports the rootfs.
- **cpio**, **lz4**, **e2fsprogs** (`mke2fs`, `debugfs`): Gondolin image build.
- QEMU is only needed when `/dev/kvm` is unavailable — with kvm, gondolin
  uses libkrun (installed automatically with the npm package).
- Node.js >= 22.19.

## Install

Install dependencies and the extension itself:

```bash
cd ~/path/to/pi-gondolin-oci
npm install --ignore-scripts
pi install /path/to/pi-gondolin-oci
```

Or run pi with the the (uninstalled) extension loaded:

```bash
pi -e ~/path/to/pi-gondolin-oci
```

## Usage

Drop a `Dockerfile` (or `Containerfile`) in your project and start pi —
that's it. On first start the image is built and the Gondolin guest assets
are assembled (a few minutes, one-time); later sessions reuse the cache.

The image must contain `/bin/sh` and ideally `bash`; everything else is up
to you:

```dockerfile
FROM fedora:45
RUN dnf -y install gcc make git ripgrep python3 && dnf clean all
# Copy a custom AGENTS.md that will be read by the agent after VM startup
COPY AGENTS.md /etc/pi-gondolin-oci/AGENTS.md
```

By default, `$PWD` is mounted at the same absolute path inside the VM
(host-identical guest paths, matching the `pig` wrapper). A bare `pi`
process configures itself exactly like `pig` does: the config is selected
by the directory name (`$XDG_CONFIG_HOME/pi-gondolin-oci/<basename of
$PWD>.yml`) when no project-local config exists, and the workspace is
mounted at the process's own cwd. Use the config file to export more
and/or into custom paths.

## Config file

Guest settings and extra mounts are configured in a project config file —
`pi-gondolin-oci-config.yml` or `.pi-gondolin-oci/config.yml`, whichever
exists — searched upwards from the working directory. When none exists,
the pig-style config `$XDG_CONFIG_HOME/pi-gondolin-oci/<basename of the
working directory>.yml` is used (also tried against the main repository
root when the working directory is a linked git worktree), so spawned
subagents — which run bare `pi` without the `pig` wrapper — resolve the
same configuration as their parent session.

Additionally, the defaults in `$XDG_CONFIG_HOME/pi-gondolin-oci/default.yml`
apply to every session unless overwritten by the project-specific file.

Search order:

1. `GONDOLIN_MOUNT_CONFIG` env var (explicit override)
2. `pi-gondolin-oci-config.yml` / `.pi-gondolin-oci/config.yml`, searched upwards
3. `$XDG_CONFIG_HOME/pi-gondolin-oci/<basename of cwd>.yml` (pig's rule;
   for a linked worktree, the main repository root's basename is tried)
4. none found → `default.yml` defaults only

```yaml
dockerfile: ./contrib/ci/Dockerfile  # build this Dockerfile

# Alternatively, use the OCI image as base:
# oci_image: fedora:42            # use this OCI image reference
# Alternatively, use a specific image you've built earlier
# image: ./my-gondolin-assets     # prebuilt gondolin asset dir

rootfs_size: 40G            # guest rootfs size (default 2G)
memory: 8G                  # guest memory in qemu size syntax (gondolin default 1G)
cpus: 4                     # guest vCPU count (gondolin default 2)
worktree_git_mount: true    # auto-mount the main repository git dir for
                            # linked worktrees/submodules (default true)

# Host-mapped raw TCP egress. The guest has no NAT: any TCP that is not
# mediated HTTP(S) is dropped. tcp_hosts opens explicit tunnels: for each
# mapping the gondolin daemon (on the host) resolves and connects the
# upstream, and the guest connects to the mapped hostname as if it were
# local. Keys are guest hostnames (optionally host:port for port-specific
# rules); values are upstream host:port. Enabling a mapping also switches
# the synthetic DNS to per-host mode, so each mapped name gets its own
# address.
tcp_hosts:
  t450.local: t450.local:22   # `ssh t450.local` from the guest reaches the host's t450:22
  frog.local: frog.local:22

mounts:
  - /home/me/large-dataset:/mnt/data:ro
```

The config file (and `Dockerfile`-selection metadata) is masked from the
guest; the Dockerfile itself stays visible through the workspace mount.

An example `default.yml` may look like this:

```yaml
mounts:
  - /home/whot/.pi/agent/skills:/home/whot/.pi/agent/skills:ro
  - /home/whot/.pi/extensions:/home/whot/.pi/extensions:ro

dockerfile: Dockerfile.default

image_size: 8G
memory: 4G
cpus: 2
worktree_git_mount: true
```
With this default in place, any project's pi agent will have access
to its skills and extensions. Where pi is started without a project-specific
configuration it will also create a small 8G image based on the
`Dockerfile.default` (path is relative to `default.yml`).


## Image source precedence

1. `image:` in the config file — a prebuilt Gondolin asset
   directory (escape hatch; used as-is)
2. `GONDOLIN_OCI_IMAGE` env var — an existing OCI image reference
   (e.g. `fedora:42`), pulled/exported by gondolin
3. `GONDOLIN_DOCKERFILE` env var — build this Dockerfile
4. `oci_image:` / `dockerfile:` in the config file
5. `Dockerfile`, `Containerfile`, `.pi/Dockerfile` or `.pi/Containerfile`
   in the working directory
6. Nothing found → Gondolin's stock Alpine image, with a warning

## Environment variables

| Variable                     | Meaning                                                                                                                                                                                                     |
|------------------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `GONDOLIN_DOCKERFILE`        | Path to the Dockerfile to build                                                                                                                                                                             |
| `GONDOLIN_BUILD_CONTEXT`     | Build context dir (default: the Dockerfile's dir)                                                                                                                                                           |
| `GONDOLIN_OCI_IMAGE`         | Use an existing OCI image reference instead of building                                                                                                                                                     |
| `GONDOLIN_CONTAINER_RUNTIME` | `podman` or `docker` (default: auto-detect, podman first)                                                                                                                                                   |
| `GONDOLIN_ARCH`              | Target arch `x86_64`/`aarch64` (default: host arch)                                                                                                                                                         |
| `GONDOLIN_FORCE_BUILD=1`     | Rebuild the OCI image and guest assets, ignoring caches                                                                                                                                                     |
| `GONDOLIN_GUEST_WORKSPACE`   | Guest mount point for the workspace (default: the host cwd, so guest paths are host-identical; honored only when it matches the process cwd — subagent children inherit the parent's value, which is ignored for a different cwd; also config key `workspace`)                 |
| `GONDOLIN_MOUNT_CONFIG`      | Explicit mounts-config file path                                                                                                                                                                            |
| `GONDOLIN_CLI_PATH`          | Explicit path to the gondolin CLI script (auto-detected from the extension's node_modules normally)                                                                                                         |
| `GONDOLIN_ROOTFS_SIZE`       | Guest rootfs size, e.g. `2G` (default `2G`; also config key `rootfs_size`). Virtual size: the ext4 is sparsified after the build and sessions run on a copy-on-write overlay, so it costs little host disk  |
| `GONDOLIN_MEMORY`            | Guest memory, e.g. `4G` (gondolin default `1G`; also config key `memory`, env var wins)                                                                                                                     |
| `GONDOLIN_CPUS`              | Guest vCPU count (gondolin default `2`; also config key `cpus`, env var wins)                                                                                                                               |

## Subagents and shared sessions

Subagent extensions (zdev workers, pi-subagents, ...) spawn children as
bare `pi` processes. Instead of booting their own VM, such a child attaches
to the **parent session's VM** when it can:

- The parent advertises its session in two ways: through
  `GONDOLIN_OCI_SESSION` / `GONDOLIN_OCI_SESSION_INFO` environment variables
  (session id + workspace/mount metadata) for children that inherit its
  environment, **and** through a file-based registry at
  `~/.cache/gondolin/pi-oci-sessions/<session-id>.json` for children that do
  not. Terminal-multiplexer panes (tmux/zellij windows spawned by subagent
  extensions) get a fresh login-shell environment and never see the env
  vars — the registry is what lets them find the parent anyway.
- A child attaches when the parent session is alive, the child's cwd is
  covered by the parent's mounts, and the parent uses host-identical guest
  paths (the default). `bash` then runs over gondolin's session IPC socket;
  file operations run host-side (the mounts are host-backed and write
  through). Registry liveness is checked via the recorded pid plus
  gondolin's own session lookup (pid + socket), and dead entries are
  garbage-collected opportunistically.
- Anything else — no parent, dead parent session, cwd outside the parent's
  mounts — transparently falls back to a fresh VM (per the pig-style config
  resolution above, so worktree children get the right image too).
- A child in client mode keeps the root session's advertisement, so
  grandchildren share the same VM.

Notes and limitations:

- Children depend on the parent process staying alive (the VM dies with it);
  a lost connection is detected and the next tool call falls back to a fresh
  VM.
- The control protocol has no per-process kill: aborting a `bash` call
  closes the connection and the tool call fails, but the command may keep
  running inside the sandboxed guest.
- All children share one guest's CPU/memory; parallel workloads that need
  real isolation should run outside the parent's mounts to get their own VM.

### zdev worktrees

zdev creates linked source worktrees at run time. Create them **inside the
destination repository**, e.g. `<destination>/.zdev/worktrees/<task-id>`, so
they are covered by the parent session's workspace mount and workers can
share the VM. A ready-to-paste instruction for global agent instructions
(`~/.pi/agent/AGENTS.md`):

```
When creating zdev source worktrees, place them at
<destination>/.zdev/worktrees/<task-id> so sandboxed sessions share the
workspace mount.
```

Worktrees outside the parent's mounts still work — those children boot their
own VM — but lose the shared-session benefits.

## Git worktrees and submodules

When pi runs inside a linked git worktree (or a repository with submodules),
the workspace's `.git` is a file pointing at the main repository's git
directory — which lives outside the workspace and would be invisible in the VM,
breaking most `git` commands.

This extension detects this and automatically mounts the main repository's git
directory as `rw` into the guest at its host-identical path, so git commands
work unchanged.

Note: this gives the VM read-write access to the whole main repository git
directory (all branches' objects and refs), not just the worktree's — inherent
to committing from a worktree. Set `worktree_git_mount: false` in the config
file to disable this behavior.

## Caching

Built images and guest assets live in `~/.cache/gondolin/pi-gondolin-oci/`,
keyed by a hash of the Dockerfile contents, context dir, runtime and arch.
(Caches from older versions in `~/.cache/gondolin/oci/` are ignored.)
Editing the Dockerfile triggers a rebuild.

Where a Dockerfile includes a `COPY` command or some other external
file and only those external file changes, `GONDOLIN_FORCE_BUILD=1` is required
to force a rebuild of the image.

## Disk space inside the guest

The guest rootfs defaults to 2G (configurable via `GONDOLIN_ROOTFS_SIZE`
or `rootfs_size`). It is per-session (copy-on-write overlay): changes
outside `/workspace` are discarded when the VM stops. For anything
disk-heavy — checkouts, build artifacts, package caches — use
`/workspace`, which is the host working directory mounted through and has
the host's full space. The ext4 asset is sparsified after the build, so a
large configured size costs little on the host.

## Security notes

- The VM boundary is real (libkrun/QEMU micro-VM): guest processes cannot
  reach the host except through the mounted workspace and gondolin's
  network policy.
- Commands inside the VM inherit the pi process environment: do not
  treat it as a credential boundary for env-var-supplied keys.
- The Dockerfile build runs on the **host** with your normal container
  runtime privileges — only the resulting rootfs is untrusted-code
  territory.
- Gondolin intercepts guest TLS traffic with a per-boot mitm CA
  (`gondolin-mitm-ca`, kept at `/etc/gondolin/mitm/ca.crt` in the guest).
  Guest tools that follow the injected `SSL_CERT_FILE`/`CURL_CA_BUNDLE`/
  `NODE_EXTRA_CA_CERTS` env vars work out of the box; for everything else
  (git's libcurl, Go/rustls binaries, Java, ...) the extension installs the
  CA into the guest system trust store (`update-ca-trust` /
  `update-ca-certificates`) right after VM start.

## Vendored gondolin patches

The pinned gondolin dependency (0.14.0) has two bugs that break OCI
builds from distros with read-only directories (Fedora hits both via
`/etc/pki/ca-trust/extracted`):

1. `hardenExtractedRootfs()` rewrites absolute symlinks but cannot unlink
   them from read-only parent directories (EACCES).
2. The build workdir cleanup `rmSync` fails with EACCES on read-only
   directories.

The extension applies idempotent in-place patches to its
`node_modules/@earendil-works/gondolin` copy before running a build (see
`patchGondolinDist` in `oci-build.ts`): the symlink relink, the workdir
cleanup, and the tar extraction (the extracted rootfs is made
owner-readable/writable via `chmod -R u+rw`, since Fedora keeps `/usr`
read-only, breaking every later build step writing into the tree, and
ships mode-0000 files like `/etc/gshadow` that keep mke2fs from reading
them).

A pristine copy of each patched file is kept alongside it
(`<file>.pi-gondolin-orig`) so extension upgrades replace older patch
versions cleanly. The patches reapply automatically after `npm install`
and are skipped with a warning if gondolin's code no longer matches
(e.g. after a version bump — revisit the patches then).

## Limitations

- Only the rootfs comes from the OCI image; kernel and initramfs are
  always Alpine-built by gondolin's pipeline.
