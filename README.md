# DSH × MSYS2 UCRT64 bash (agent preset + sandbox runtime)

English | [简体中文](README.zh.md)

This repository is the **dsh-bash-ucrt64** DSH plugin package. It contributes
the `bash-ucrt64` agent preset (an independent sandboxed MSYS2 UCRT64 bash
executor), the active DSH core provider extension point patch, and the MSYS2 runtime patch
and build/deploy scripts needed to run the MSYS2 runtime under DSH's Windows
ACL sandbox.

The plugin follows
[`docs/dsh-bash-ucrt64-preset-goal.md`](docs/dsh-bash-ucrt64-preset-goal.md):
the shell is a selectable agent preset rather than a retarget of the host
`ctx.shell`. The plugin architecture itself does not require DSH source
changes, but confined execution requires the active DSH core provider extension point
patch maintained under [`patches/dsh-core/`](patches/dsh-core/README.md) and
applied to the DSH build; the stock official `0.3.0-rc.2` does not include
that patch. The DSH patch is part of the runtime deliverable (see [Current architecture](#current-architecture)).

## Current architecture

1. **Preset registration and settings host (host plane).** `cordis.patch.yml`
   inserts `bash-ucrt64-presets` and the empty bare-package row
   `bash-ucrt64-client-host` (`host.js`). The latter lets DSH discover this
   package's browser half without mounting the executor on the host plane.
   `presets.js` injects `agentPresets`, reads the shipped `standard` preset
   from the installed `@deepseek-ai/dsh-web-app` package, composes a definition
   and calls `ctx.agentPresets.register()`. The host `tool-bash` / `tool-pwsh`
   rows and the host `ctx.shell` are left untouched.
2. **Preset realm.** `preset-data.js` replaces the shipped shell rows with the
   isolated group `bash-ucrt64-shell` (`isolate: { shell: true, terminals: true }`).
   It contains this package's executor (`index.js`), the harness terminal
   registry and PTY rows, the shipped `tool-bash` row, and a disabled persistent
   bash row.
3. **Executor and sandbox boundary.** `index.js` provides the realm's
   `ctx.shell` and runs `[bashPath, '-c', command]`. It builds the UCRT64 child
   environment and strips forged `DSH_MSYS*` variables. For `read-only` /
   `workspace-write`, it verifies the patched runtime and sets
   `sandboxPolicy.privateNamespaceProvider` before calling
   `ctx.sandbox.confine()`. `msys2-namespace.mjs` supplies the per-execution
   capability SID, namespace SDDL and child environment to the Windows ACL
   runner. `danger-full-access` runs unconfined without a private namespace.
4. **Runtime side.** `scripts/msys2-runtime/` builds the patched
   `msys-2.0.dll` that consumes the private namespace handle/SID and re-exports
   the namespace environment before fork. A patch copy ships under
   `patches/msys2-runtime/`.
5. **DSH core side.** `patches/dsh-core/0001-dsh-provider-seam.patch` is the
   active DSH core patch that adds the generic `privateNamespaceProvider` extension point
   to the Windows ACL sandbox and its runner. It is maintained as a runtime
   deliverable and must be applied to the DSH build used for confined sessions. The plugin architecture itself
   still does not modify DSH source; see
   [`patches/dsh-core/README.md`](patches/dsh-core/README.md).

### Current compatibility status (2026-12-17)

- The plugin architecture works without DSH source changes: preset
  registration works on stock official DSH `0.3.0-rc.2` (a session selecting
  `bash-ucrt64` receives that preset and the `bash-ucrt64:environment` prompt
  section), and the Settings page is registered through the bundle's browser
  half.
- `danger-full-access` MSYS2 bash works with the patched runtime.
- Confined `read-only` / `workspace-write` requires the DSH core
  provider extension point patch (plus the MSYS2 runtime patch). The active DSH core
  patch is `patches/dsh-core/0001-dsh-provider-seam.patch`; it is ported to
  `0.3.0-rc.1` and applies cleanly to the affected `0.3.0-rc.2` files. Apply it
  to the DSH build used for confined sessions.
- Stock official DSH `0.3.0-rc.2` does not include that patch, so confined
  execution fails there with `couldn't create signal pipe, Win32 error 5`.
  Apply the active DSH core patch to the DSH build.
- Restricted-mode end-to-end acceptance on a DSH build with the provider extension point
  patch applied is still required.

## Repository layout

| Path | Contents |
| --- | --- |
| root (`package.json`, `host.js`, `index.js`, `presets.js`, `preset-source.js`, `preset-data.js`, `client.js`, `prompt.js`, `msys2-namespace.mjs`, `cordis.patch.yml`, `locale/`, `icon.svg`) | the `dsh-bash-ucrt64` plugin package: MSYS2 bash executor, preset registration/composition, namespace provider, settings page and bundle rows |
| `patches/msys2-runtime/` | runtime patch copy shipped with the plugin (`0001-…patch`, diagnostic `-dev.patch`) and its build notes |
| `patches/dsh-core/` | active DSH core provider extension point patch (`0001-dsh-provider-seam.patch`) and its apply notes |
| `scripts/` | `smoke-test-ucrt64.sh`, `xmake-msys2-runtime.sh`, `deploy-msys2-runtime.sh`, `msys2_runtime.lua` (xmake task body), and `msys2-runtime/` (canonical runtime patches, probes, runtime-side docs, build output ignored) |
| `xmake.lua` | xmake task `msys2-runtime` |
| `docs/` | architecture goal, DSH core provider extension point RFC and port record, and full problem → architecture → iteration write-up (English and Chinese) |
| `docs/history/logs/` | raw diagnostic `dsh-diag` logs from the diagnostic build, described in `docs/history/logs/README.md` |

## Plugin: how it works

The bundle's `cordis.patch.yml` inserts two host-plane rows:
`bash-ucrt64-presets`, which registers the `bash-ucrt64` agent preset, and the
empty bare-package row `bash-ucrt64-client-host` (`host.js`), which lets DSH
discover this package's browser half. The host plane keeps its shipped
`tool-bash` / `tool-pwsh` defaults; this bundle does not override them and does
not touch the host `ctx.shell`.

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
- DSH with the agent preset API and Windows ACL sandbox support (preset
  registration verified on `0.3.0-rc.2`).
- For confined (`read-only` / `workspace-write`) execution, the DSH sandbox
  core must expose the `privateNamespaceProvider` extension point. Apply
  [`patches/dsh-core/0001-dsh-provider-seam.patch`](patches/dsh-core/README.md)
  to the DSH build (the active DSH core patch); stock official `0.3.0-rc.2`
  does not include it. `danger-full-access` does not require this extension
  point, but loses the file sandbox.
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
point it at another root. The bundle ships with the conventional
`C:\msys64` / `C:\msys64\usr\bin\bash.exe` defaults; override both values in a
profile patch row when using another MSYS2 root (for example an isolated patched
runtime).

You can also edit `bashPath` and `msys2Root` interactively in DSH: open
**Settings → MSYS2 UCRT64 Bash**. The same page is reachable from the
`bash-ucrt64-client-host` row under **Plugins → dsh-bash-ucrt64**. Saving writes
the profile override for the `bash-ucrt64-presets` row and re-registers the
preset for newly created sessions; existing sessions keep the preset revision
they were created with. The remaining fields stay YAML-only for now.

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
  checksum, switches its Cygwin source URL to the GitHub mirror, and builds the
  `msys2-runtime` package.
- `scripts/deploy-msys2-runtime.sh` deploys the built package into an isolated
  MSYS2 root, with backup and SHA-256 verification.
- `scripts/msys2-runtime/check-fork-pid.pl` and `object_namespace_probe.cpp`
  are the runtime regression probes; runtime-side docs live in
  `scripts/msys2-runtime/docs/`.

### Build prerequisites

Run these scripts from a normal MSYS2 **UCRT64** Bash (`MSYSTEM=UCRT64`); the
script rejects other shells. The UCRT64 environment must provide:

- `xmake` on `PATH` (normally `<msys2Root>/ucrt64/bin/xmake`);
- `git`, `make`, `patch`, `pacman`, `makepkg` and `cygpath`;
- the MSYS2 PKGBUILD dependencies checked by `--check`:
  `autotools`, `cocom`, `docbook-xsl`, `gcc`, `gettext-devel`, `git`,
  `libiconv-devel`, `libzstd-devel`, `mingw-w64-cross-crt`,
  `mingw-w64-cross-gcc`, `mingw-w64-cross-zlib`, `perl`, `xmlto` and
  `zlib-devel`;
- network access to GitHub for the pinned `MSYS2-packages` checkout.

The script does not inject a default proxy. Configure a proxy through the
standard `http_proxy`, `https_proxy`, `all_proxy`, `HTTP_PROXY`, `HTTPS_PROXY`,
`ALL_PROXY` and `no_proxy`/`NO_PROXY` environment variables, or through wrapper
arguments (which override the environment): `--proxy <url>`,
`--http-proxy <url>`, `--https-proxy <url>`, `--all-proxy <url>` and
`--no-proxy <list>`. `--proxy` fills the three proxy variables when a more
specific flag is not supplied. `--check` reports any missing tool or package
before attempting a build.

From a normal MSYS2 UCRT64 shell:

```bash
bash scripts/xmake-msys2-runtime.sh --check   # check toolchain only
bash scripts/xmake-msys2-runtime.sh           # build package
bash scripts/deploy-msys2-runtime.sh --root /path/to/isolated-msys2-root
```

Arguments work as an alternative to the environment variables (arguments win):

```bash
# build in a custom directory with the diagnostic patch
bash scripts/xmake-msys2-runtime.sh \
  --build-root /tmp/dsh-runtime-build \
  --variant dev --check

# configure a proxy for the build
bash scripts/xmake-msys2-runtime.sh \
  --proxy http://proxy.example:3128 --no-proxy "*.internal,.corp" \
  --build-root /tmp/dsh-runtime-build --check

# build and deploy to an isolated root
bash scripts/xmake-msys2-runtime.sh \
  --build-root /tmp/dsh-runtime-build \
  --runtime-root /path/to/isolated-msys2-root --install

# deploy separately (dry-run shown)
bash scripts/deploy-msys2-runtime.sh \
  --build-root /tmp/dsh-runtime-build \
  --root /path/to/isolated-msys2-root --dry-run
```

Run `bash scripts/xmake-msys2-runtime.sh --help` for wrapper usage. Options after
`--` (and unrecognized options) are passed through to `xmake msys2-runtime`.

Set `DSH_RUNTIME_PATCH_VARIANT=dev` to build the diagnostic `-dev` patch.
`--root` may be replaced by the `DSH_MSYS2_RUNTIME_ROOT` environment variable;
one of the two is required. Build output and temporary files go under
`scripts/msys2-runtime/build/`, which is git-ignored; set
`DSH_MSYS2_RUNTIME_BUILD_ROOT` to use another build directory. If the
repository is inside a Low-integrity DSH sandbox workspace, compiled Cygwin
tools cannot create their shared objects there; point that variable at a
Windows absolute path to a normal directory outside the sandboxed workspace (for
example `C:/msys64/tmp/dsh-runtime-build`). The build pins
`msys2-runtime` 3.6.12 (commit
`50c44b7c03c8a3298dc838b8768973e2020b9ed6`) and its MSYS2-packages recipe
revision; newer runtime versions need a rebased patch and updated pins.
The resulting DLL is derived from `msys2-runtime`/Cygwin; redistributing built
binaries requires complying with the upstream license and source-offer terms.

## DSH core provider extension point patch

The plugin architecture does not require DSH source changes. Confined runtime
does require the DSH Windows ACL sandbox core to expose
`privateNamespaceProvider`, so this repository also maintains the active DSH
core patch
[`patches/dsh-core/0001-dsh-provider-seam.patch`](patches/dsh-core/0001-dsh-provider-seam.patch).
It is maintained as part of the runtime deliverable. Apply it to the DSH source
checkout used to build the runtime; the port record and scope are in [`patches/dsh-core/README.md`](patches/dsh-core/README.md)
and [`docs/dsh-core-provider-extension-point-port.md`](docs/dsh-core-provider-extension-point-port.md).
Stock official DSH `0.3.0-rc.2` does not include this patch, so its confined
sessions fail even though preset registration and `danger-full-access` work.

## Quick start

1. **Build and deploy the patched runtime** into the isolated MSYS2 root with
   the scripts above (or patch/build `msys2-runtime` 3.6.12 at commit
   `50c44b7c03c8a3298dc838b8768973e2020b9ed6` using
   `scripts/msys2-runtime/0001-dsh-private-object-namespace.patch`).
2. **Apply the DSH core provider extension point patch** to the DSH build used for the
   runtime (see [`patches/dsh-core/README.md`](patches/dsh-core/README.md));
   stock official DSH `0.3.0-rc.2` lacks this active patch.
3. **Install this plugin package** into a DSH profile and create a new session
   selecting the `bash-ucrt64` agent preset. The preset's executor sets
   `privateNamespaceProvider` automatically for restricted calls.
4. **Verify** inside a confined session using the `bash-ucrt64` preset with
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
| Host | Windows 10/11 x64 |
| DSH | 0.3.0-rc.2: preset registration verified; active DSH core provider extension point patch maintained in `patches/dsh-core/` and applicable to 0.3.0-rc.2; confined acceptance on the patched build remains to be recorded; original provider verification on 0.2.3-alpha.4 |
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
- The stock official DSH `0.3.0-rc.2` sandbox core does not include the
  provider extension point, so confined `bash-ucrt64` sessions fail on that unpatched
  build. The project maintains the DSH core patch
  [`patches/dsh-core/0001-dsh-provider-seam.patch`](patches/dsh-core/README.md);
  apply it to the DSH build. This is a required runtime patch.
- MSYS2 path semantics (`/d/...`, `/tmp` = `<msys2Root>\tmp`) apply inside
  MSYS2 tools; DSH's own `read` / `grep` / `glob` / `edit` tools accept Windows
  native paths or workspace-relative paths only.
- The runtime build scripts were verified end-to-end on a clean MSYS2 UCRT64
  toolchain: the xmake task built `msys2-runtime` 3.6.12 and the deploy dry-run
  passed. The runtime patch remains pinned to that version; newer versions need
  a rebase.
- Git for Windows ships the same class of runtime and fails identically under a
  restricted token; it needs the same runtime patch rebased onto its
  `msys-2.0.dll` source. The patch pattern is runtime-agnostic.
- The logs in `docs/history/logs/` are raw diagnostic output: they contain
  process IDs and run-specific markers, not local filesystem paths.
