---
name: gondolin-oci-vm
description: Environment constraints for the Gondolin micro VM (pi-gondolin-oci extension). Use for any task involving package installation, building/compiling, or disk-space-heavy operations.
---

# Gondolin micro VM environment (pi-gondolin-oci)

You are running inside a Gondolin micro VM. Check `/etc/os-release` to see
which distribution the guest filesystem is based on.

- The distribution in the guest can differ from the host; use the package
  manager matching it (`apk` on Alpine, `dnf` on Fedora, `apt` on Debian, ...).
- Packages can be installed when needed, provided there is sufficient free
  disk space — check with `df -h` first, which there should be in most cases.
- Anything outside the workspace is ephemeral and will be removed upon VM
  shutdown; write anything that must survive into the workspace.
