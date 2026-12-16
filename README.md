# DSH × MSYS2 UCRT64 bash (agent preset + sandbox runtime)

English | [简体中文](README.zh.md)

This repository is the **dsh-bash-ucrt64** DSH plugin package. It contributes
the `bash-ucrt64` agent preset (an independent sandboxed MSYS2 UCRT64 bash
executor) and carries the MSYS2 runtime patch and build/deploy scripts needed
to run the MSYS2 runtime under DSH's Windows ACL sandbox.

The plugin follows
[`docs/dsh-bash-ucrt64-preset-goal.md`](docs/dsh-bash-ucrt64-preset-goal.md):
the shell is a selectable agent preset rather than a retarget of the host
`ctx.shell`. **No DSH source code is modified by the plugin.**

## Repository layout

| Path | Contents |
| --- | --- |
| root (`package.json`, `index.js`, `presets.js`, `preset-source.js`, `preset-data.js`, `prompt.js`, `msys2-namespace.mjs`, `cordis.patch.yml`, `locale/`, `icon.svg`) | the `dsh-bash-ucrt64` plugin package: MSYS2 bash executor, preset registration/composition, namespace provider and bundle row |
| `patches/msys2-runtime/` | runtime patch copy shipped with the plugin (`0001-…patch`, diagnostic `-dev.patch`) and its build notes |
| `scripts/` | `smoke-test-ucrt64.sh`, `xmake-msys2-runtime.sh`, `deploy-msys2-runtime.sh`, `msys2_runtime.lua` (xmake task body), and `msys2-runtime/` (canonical runtime patches, probes, runtime-side docs, build output ignored) |
| `xmake.lua` | xmake task `msys2-runtime` |
| `docs/` | architecture goal and full problem → architecture → iteration write-up (English and Chinese) |
| `docs/history/logs/` | archived raw `dsh-diag` logs from the diagnostic build, described in `docs/history/logs/README.md` |

## Plugin: how it works

The bundle's `cordis.patch.yml` inserts one host-plane row,
`bash-ucrt64-presets`, which registers the `bash-ucrt64` agent preset. The host
plane keeps its shipped `tool-bash` / `tool-pwsh` defaults; this bundle does not
override them and does not touch the host `ctx.shell`.

- `presets.js` — Host plugin injecting `agentPresets`. It reads the installed
  `@deepseek-ai/dsh-web-app` package's shipped `presets/standard.patch.yml`
  (`preset-source.js`), composes the definition (`preset-data.js`) and calls
  `ctx.agentPresets.register()`.
- `preset-data.js` — Replaces the shipped `standard` preset's `tool-bash` and
  `tool-pwsh` rows with an isolated `cordis:group` (`bash-ucrt64-shell`,
  `isolate: { shell: true, terminals: true }`) containing:
  - the `bash-ucrt64` executor row (this package's `index.js`);
  - the harness terminal registry and PTY backend rows;
  - the shipped `tool-bash` row (platform `disabled` condition dropped);
  - a disabled persistent bash row (kept as a switchable extra; not part of
    the first version's active tool set).
- `index.js` — Independent `LocalBashExecutor` subclass (default export) that
  provides `ctx.shell` inside the preset realm:
  - runs `[bashPath, '-c', command]`;
  - builds the UCRT64 environment (`MSYSTEM=UCRT64`, `MSYSTEM_PREFIX` /
    `MINGW_PREFIX`, `CHERE_INVOKING`, `MSYS2_PATH_TYPE`, `GOROOT`, and
    `ucrt64\bin` / `usr\bin` ahead of `PATH`);
  - strips caller-forged `DSH_MSYS2_PRIVATE_NAMESPACE`,
    `DSH_MSYS_NAMESPACE_HANDLE` and `DSH_MSYS_NAMESPACE_SID` values and sets
    `GIT_CONFIG_COUNT=0`;
  - for `read-only` / `workspace-write`, sets
    `sandboxPolicy.privateNamespaceProvider` to `./msys2-namespace.mjs` and
    verifies the patched `msys-2.0.dll` before spawning;
  - wraps the exact bash argv through `ctx.sandbox.confine()` and reports
    runner-failure / denial facts;
  - for `danger-full-access`, spawns unconfined without requesting a private
    namespace or checking the patched runtime;
  - contributes a system-prompt section describing MSYS2 path semantics and
    the boundary with DSH's host tools.
- `msys2-namespace.mjs` — Provider describing the per-execution capability
  SID, namespace SDDL and `DSH_MSYS_*` environment entries to the Windows ACL
  runner.

First version scope: only `bash-ucrt64` (following the shipped `standard`
composition) is registered. `minimal` / `ptc` variants and the persistent shell
tool are not enabled yet.

## Requirements and configuration

- Windows; MSYS2 with the UCRT64 environment.
- DSH with the agent preset API and Windows ACL sandbox support (`0.3.0-rc.2`
  verified).
- The patched MSYS2 runtime documented under
  [`patches/msys2-runtime`](patches/msys2-runtime/README.md) for restricted
  (`read-only` / `workspace-write`) sessions.
- The plugin's dependencies installed alongside the package path node_modules
  must resolve `@deepseek-ai/dsh-bash-local`, `@deepseek-ai/dsh-sandbox`,
  `@deepseek-ai/schemastery` and `yaml`.

Configure the local installation in `cordis.patch.yml` under the
`bash-ucrt64-presets` row (`bashPath`, `msys2Root`, optional
`expectedRuntimeSha256`, `diagnosticLog`, `promptSection`,
`denialSignatureAdditions`). `bashPath` must be absolute and the shell
executable and root settings must match the same installation. The executor
sets `MSYSTEM_PREFIX` and `MINGW_PREFIX` explicitly so inherited values cannot
point it at another root.

## Runtime patch, build and deploy scripts

The runtime side (`scripts/msys2-runtime/` and `patches/msys2-runtime/`) is a
patch series for `msys2-runtime` that mirrors the per-execution capability SID
into the DACLs of the objects the runtime creates, and re-exports the namespace
environment immediately before each `fork`'s `CreateProcessW`. The runtime
patch copy is also shipped by the plugin package.

The build tooling lives in this repository's `scripts/` and `xmake.lua`:

- `scripts/xmake-msys2-runtime.sh` fixes the UCRT64 environment and runs
  `xmake msys2-runtime` (task body in `scripts/msys2_runtime.lua`); it rebuilds
  the MSYS2 recipe, copies the maintained patch from
  `scripts/msys2-runtime/`, rewrites the official PKGBUILD patch list and
  checksum, and builds the `msys2-runtime` package.
- `scripts/deploy-msys2-runtime.sh` deploys the built package into an isolated
  MSYS2 root, with backup and SHA-256 verification.
- `scripts/msys2-runtime/check-fork-pid.pl` and `object_namespace_probe.cpp`
  are the runtime regression probes; runtime-side docs live in
  `scripts/msys2-runtime/docs/`.

From a normal MSYS2 UCRT64 shell:

```bash
bash scripts/xmake-msys2-runtime.sh --check   # check toolchain only
bash scripts/xmake-msys2-runtime.sh           # build package
bash scripts/deploy-msys2-runtime.sh          # deploy to DSH_MSYS2_RUNTIME_ROOT
```

Set `DSH_RUNTIME_PATCH_VARIANT=dev` to build the diagnostic `-dev` patch.
The build and deploy scripts write under `scripts/msys2-runtime/build/`, which
is git-ignored.

## Quick start

1. **Build and deploy the patched runtime** into the isolated MSYS2 root with
   the scripts above (or patch/build `msys2-runtime` 3.6.12 at commit
   `50c44b7c03c8a3298dc838b8768973e2020b9ed6` using
   `scripts/msys2-runtime/0001-dsh-private-object-namespace.patch`).
2. **Install this plugin package** into a DSH profile and create a new session
   selecting the `bash-ucrt64` agent preset. The preset's executor sets
   `privateNamespaceProvider` automatically for restricted calls.
3. **Verify** inside a confined session using the `bash-ucrt64` preset with
   `scripts/smoke-test-ucrt64.sh` and the fork/git checks:

   ```bash
   perl scripts/msys2-runtime/check-fork-pid.pl
   git init -q r1 && git -C r1 -c user.name=t -c user.email=t@t.invalid commit -q --allow-empty -m init
   git ls-remote r1
   git clone r1 c1
   ```

## Verification performed

### Fresh-environment smoke test

Run `scripts/smoke-test-ucrt64.sh` from a DSH session using the `bash-ucrt64`
preset's `bash` tool. It checks the active MSYS2 root, UCRT64 selection, the
private-namespace marker, inherited handle and capability SID when requested,
an explicit Bash subshell (the direct `fork` check), child-Bash startup, a
native Windows child process, and Node/npm only when installed, plus the
filesystem write boundary of the session workspace when a write mode is
supplied. Missing Node/npm is reported as `SKIP`, not a Bash failure.

```bash
source scripts/smoke-test-ucrt64.sh \
  /path/to/msys2-root restricted /path/to/workspace workspace-write
```

Arguments are `<root> <mode> [workspace] [write-mode]`. `write-mode` is
`workspace-write` (inside must succeed, outside must be denied), `read-only`
(both denied), `full-access` (both allowed), or `any` (report only, the
default).

### Unit tests

```bash
npm test
```

The suite covers UCRT64 environment construction, forged namespace-variable
stripping, policy/provider selection, fail-closed runtime checks, confined and
full-access execution argv/env, prompt registration, shipped-preset parsing,
preset composition and registration/disposal behavior.

## MSYS2 runtime requirement

Restricted mode uses a private Windows object namespace. The DSH Windows ACL
runner loads this plugin's `msys2-namespace.mjs` provider, which describes the
random capability SID, the namespace SDDL and the child environment; the runner
materializes one namespace per command, adds that SID to the restricted token
and passes the namespace root handle to the child. The MSYS2 runtime must be
built with
`scripts/msys2-runtime/0001-dsh-private-object-namespace.patch` (shipped copy
under `patches/msys2-runtime/`); the patched runtime uses that handle for
Cygwin/MSYS shared-object directories. With an unpatched runtime the
environment marker is inert and the runtime tries to create
`\BaseNamedObjects` entries, failing under `read-only` or `workspace-write`.
The executor fails closed before spawning when the runtime's patch marker (or
configured `expectedRuntimeSha256`) does not verify.

`danger-full-access` bypasses the ACL runner and private namespace and uses the
system MSYS2 runtime.

## Verified environment

| Item | Value |
| --- | --- |
| Host | Windows 10 Pro for Workstations, build 26100.4652, x64 |
| DSH | 0.2.3-alpha.4 end-to-end verified for the sandbox provider; core seam ported to 0.3.0-rc.1/0.3.0-rc.2 tooling |
| Sandbox | `WRITE_RESTRICTED`, Low integrity, private object namespace |
| Runtime | `msys2-runtime-3.6.12-1`, `msys-2.0.dll` `3.6.12-50c44b7c…` |
| git | `2.56.1-1` inside the sandbox root |

The full write-up (`docs/dsh-bash-ucrt64-discussion.md`) includes the
seven-step iteration log with actual commands, log lines and verification
output, plus an evidence map tying every quoted line to a file in `docs/history/logs/`.

## Limitations

- First version registers only the `bash-ucrt64` preset following the shipped
  `standard` composition; `minimal` / `ptc` and persistent terminal tools are
  future work.
- The host and shipped Web agent presets still expose Windows-native
  (PowerShell) shell tools; use the `bash-ucrt64` preset for MSYS2 bash. A
  session should use one shell preset at a time.
- MSYS2 path semantics (`/d/...`, `/tmp` = `<msys2Root>\tmp`) apply inside
  MSYS2 tools; DSH's own `read` / `grep` / `glob` / `edit` tools accept Windows
  native paths or workspace-relative paths only.
- The 0.3.0-rc.1 core port passes typecheck and provider unit tests; the
  runtime build port has not been exercised end-to-end from this repository's
  scripts yet.
- Git for Windows ships the same class of runtime and fails identically under a
  restricted token; it needs the same runtime patch rebased onto its
  `msys-2.0.dll` source. The sandbox extension point is runtime-agnostic.
- The logs in `docs/history/logs/` are raw: they contain local paths and process IDs.
