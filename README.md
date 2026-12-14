# DSH × MSYS2 UCRT64 Sandbox Compatibility (Private Object Namespace)

Run MSYS2 UCRT64 and Git Bash toolchains inside DSH's Windows ACL sandbox
without turning the sandbox off.

The sandbox confines each command with a `WRITE_RESTRICTED` token (deny-only
restricting SID list, Low integrity) and a per-execution private object
namespace. Cygwin-derived runtimes create Windows Object Manager objects —
`cygpid` sections, sigwait pipes, anonymous pipes, `winpid` symlinks, AF_UNIX
socket pairs — whose DACLs must grant the per-execution SID, or the token's
second access check rejects them. A second, subtler failure comes from Cygwin's
environment model: an MSYS `exec` leaves a trimmed Win32 environment block, and
the next `fork` inherits it without spawn information to fall back on, losing
the namespace identity and failing fork with `EAGAIN`.

This repository contains the two halves of the fix, the plugin that wires them
together, the write-up, and the raw diagnostic logs behind it.

Status: verified end-to-end on DSH 0.2.3-alpha.4 (fork probe, `git ls-remote`,
local `git clone`); the DSH core changes are ported to 0.3.0-rc.1 and pass
typecheck plus the provider unit tests, but that port is not yet exercised
end-to-end.

## Repository layout

| Path | Contents |
| --- | --- |
| `runtime/` | `msys2-runtime` patch: clean (`0001-…patch`) and diagnostic (`0001-…-dev.patch`), the `check-fork-pid.pl` regression probe, and the runtime-side write-up in `docs/` |
| `dsh-core/` | DSH-side provider seam: `0001-dsh-provider-seam.patch`, the RFC, and the 0.3.0-rc.1 port notes |
| `dsh-plugin/` | the `dsh-bash-ucrt64` plugin, including the dependency-free `msys2-namespace.mjs` provider |
| `docs/` | the full problem → architecture → iteration log write-up, in English and Chinese |
| `logs/` | the archived `dsh-diag` logs from the diagnostic build, described in `logs/README.md` |

## The two halves

**Sandbox side (`dsh-core/`).** A `PrivateNamespaceProvider` extension point:
the sandbox core keeps the generic mechanics (SID conversion, logon-SID
boundary, `CreatePrivateNamespaceW`, inheritable handle duplication, `{handle}`
expansion, single `destroy()` owner), while a dependency-free provider supplies
the capability SID, the namespace SDDL and the child environment. The runner
loads it with `--private-namespace-provider`; an unknown contract version fails
closed.

**Runtime side (`runtime/`).** A patch series for `msys2-runtime` that mirrors
that SID into the DACLs of the objects the runtime creates, and re-exports the
namespace environment immediately before each `fork`'s `CreateProcessW`.

Neither half works alone: the token and namespace are created inside the
sandbox runner's process, and a child's environment cannot be repaired after
spawn.

## Quick start

1. **Build the runtime** with the patch.

   ```bash
   # in an MSYS2 build environment, against msys2-runtime 3.6.12
   # (commit 50c44b7c03c8a3298dc838b8768973e2020b9ed6)
   patch -p1 < runtime/0001-dsh-private-object-namespace.patch
   ```

   Use `runtime/0001-dsh-private-object-namespace-dev.patch` instead when you
   need the `dsh_diag` logs (`$TMP/dsh-diag.log`).

2. **Apply the DSH core seam.**

   ```bash
   git -C /path/to/deepseek-harness apply /path/to/dsh-core/0001-dsh-provider-seam.patch
   ```

3. **Install the plugin** into your DSH profile and point the policy at the
   provider:

   ```yaml
   # sandbox policy
   privateNamespaceProvider: "<profile>/plugins/dsh-bash-ucrt64/msys2-namespace.mjs"
   ```

   `dsh-plugin/README.md` documents the Cordis rows the bundle patches.

4. **Verify** inside a confined UCRT64 session:

   ```bash
   perl runtime/check-fork-pid.pl          # expect rc=0 and a positive child pid
   git init -q r1 && git -C r1 -c user.name=t -c user.email=t@t.invalid commit -q --allow-empty -m init
   git ls-remote r1                        # expect rc=0
   git clone r1 c1                         # expect success
   ```

## Verified environment

| Item | Value |
| --- | --- |
| Host | Windows 10 Pro for Workstations, build 26100.4652, x64 |
| DSH | 0.2.3-alpha.4 (Electron 44.11.5) |
| Sandbox | `WRITE_RESTRICTED`, Low integrity, private object namespace |
| Runtime | `msys2-runtime-3.6.12-1`, `msys-2.0.dll` `3.6.12-50c44b7c…` |
| git | `2.56.1-1` inside the sandbox root |

The full write-up (`docs/dsh-msys2-sandbox-discussion.md`) includes the
seven-step iteration log with the actual commands, log lines and verification
output, plus an evidence map tying every quoted line to a file in `logs/`.

## Known limitations

- The 0.3.0-rc.1 core port passes typecheck and the provider unit tests but has
  not been exercised end-to-end.
- The AF_UNIX socket-pipe change is unverified and is **not** required for the
  verified results; it is kept as hardening.
- Git for Windows ships the same class of runtime and fails identically under a
  restricted token; it needs the same runtime patch rebased onto its
  `msys-2.0.dll` source. The sandbox extension point is runtime-agnostic.
- The logs in `logs/` are raw: they contain local paths and process IDs.

## License

MIT — see `LICENSE`. The copyright line is a placeholder; replace it with your
own name or organization before publishing.
