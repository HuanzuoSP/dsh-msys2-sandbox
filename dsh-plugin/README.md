# MSYS2 UCRT64 bash

Makes the shell commands run by this DSH profile go through **MSYS2 UCRT64
bash** on Windows, while keeping the shipped sandbox.

## How it works

The shipped `pwsh-sandbox` row stays exactly as dsh-base mounts it on Windows:
it owns the ACL-sandbox path and provides `ctx.shell`. This bundle adds a small
Cordis plugin that **retargets that live executor at runtime**:

| Patched hook | Effect |
| --- | --- |
| `argv()` | returns `[bash.exe, -c, <command>]`; the shipped `confine()` calls `this.argv(spec)` before `ctx.sandbox.confine(...)`, so the ACL runner wraps bash. |
| `resolve()` | merges the UCRT64 environment (`MSYSTEM=UCRT64`, `CHERE_INVOKING`, `MSYS2_PATH_TYPE`, `GOROOT`, and `PATH` with `ucrt64\bin` / `usr\bin` first). For `read-only` / `workspace-write`, it marks the per-call sandbox policy as requiring a private object namespace. The Windows ACL runner creates the namespace and injects its marker plus inherited handle together; caller environment values cannot forge either. |

Everything else stays the shipped implementation: confinement, denial
classification, runner-failure handling, output spilling, deadlines, background
jobs, and the `sandbox_permissions` escalation surface.

Row changes in `cordis.patch.yml`:

| Row | Change |
| --- | --- |
| `bash-ucrt64` | inserts this plugin (new row id). |
| `tool-bash` | enabled (dsh-base disables it on win32): commands arrive through the `bash` tool. |
| `tool-pwsh` | disabled, so exactly one shell tool remains. |

### Why the executor is patched instead of subclassed

A workspace bundle cannot resolve `@deepseek-ai/*` bare specifiers on its own —
they only resolve from the DSH installation graph. Reaching the live executor
through `ctx.shell` avoids that dependency entirely: `index.js` imports nothing
from DSH.

## Requirements

- MSYS2 at `D:\codex\msys2-dsh-fresh` with the UCRT64 environment.
- DSH `0.2.2-rc.5`.

Point `bashPath` / `msys2Root` at a different install in `cordis.patch.yml` if
MSYS2 lives elsewhere; Keep the shell executable and root settings on the same install. The plugin explicitly sets MSYSTEM_PREFIX and MINGW_PREFIX so inherited values cannot point the test shell at the daily root. `bashPath` must be absolute. Restricted mode also
requires the patched runtime documented under [`patches/msys2-runtime`](patches/msys2-runtime/README.md).

## Verification performed

### Fresh-environment smoke test

Run this from a DSH session using the `bash-ucrt64` shell tool. It checks the
active MSYS2 root, UCRT64 selection, the private-namespace marker, inherited handle, and capability SID when requested,
an explicit Bash subshell (the direct `fork` check), child-Bash startup, a native Windows child process, and
Node/npm only when installed, plus the filesystem write boundary of the session
workspace when a write mode is supplied. Missing Node/npm is reported as `SKIP`,
not a Bash failure. It does not install packages or run project tests.

```bash
source /d/codex/paletteGenerator/packages/bash-ucrt64/scripts/smoke-test-ucrt64.sh \
  /d/codex/msys2-dsh-fresh restricted /d/codex/paletteGenerator workspace-write
```

Arguments are `<root> <mode> [workspace] [write-mode]`. `write-mode` is
`workspace-write` (inside must succeed, outside must be denied), `read-only`
(both denied), `full-access` (both allowed), or `any` (report only, the default).
Use `full-access` for a full-access DSH session, or `auto` to report the current
mode without requiring a particular namespace marker. A passing restricted-mode
run proves that the configured patched runtime can start child processes under
the DSH private namespace and enforces the requested write boundary; it does not
prove every project dependency is installed.

The test invokes npm through Node's `npm-cli.js` when present, avoiding MSYS2's
`npm` Bash wrapper. If npm is absent, install it in the fresh UCRT64 environment
before running package scripts.

Run under the DSH Electron runtime against a real `SandboxPwshExecutor`
instance, applying the same `argv()` / `resolve()` retarget the plugin applies,
then spawning the produced argv with the produced env:

```text
$ bash -c 'command -v node; node -v; echo "MSYSTEM=$MSYSTEM"; command -v go; command -v rg'
/ucrt64/bin/node
v26.13.0
MSYSTEM=UCRT64
/ucrt64/bin/go
/ucrt64/bin/rg
```

Also confirmed: `SandboxPwshExecutor.prototype.resolve` is writable and
configurable, and an instance-level override shadows it (so the retarget takes
effect); and the shipped `confine()` reads `this.argv(spec)` before wrapping.

## Bundle row shape (why the patch uses `insert:`)

Cordis `applyPatches` treats a patch entry in one of two ways:

| Patch shape | Meaning |
| --- | --- |
| `- insert: [ ... ]` (no `id`) | append the listed rows to the root |
| `- insert: [ ... ]` (with `id`) | append into that group's `config` |
| `- id: X` plus overrides | **override a row an earlier layer already inserted** |

`bash-ucrt64` is a row no other layer defines, so it must be **inserted**. An
earlier revision wrote it as a bare `- id: bash-ucrt64` row; that form matches
nothing, and composition emitted `patch: entry "bash-ucrt64" not found` and
dropped the plugin — while the `tool-bash` / `tool-pwsh` overrides still
applied. The symptom was exactly "bundle installed and enabled, but no plugin".

`dsh.bundle.client: {}` is declared alongside `patch` because that is the
shape the desktop plugin profile validates.

## Verification performed

`loadProfileDirectory` + `composeEntries` from the packaged
`@deepseek-ai/dsh-app-boot`, run with `ELECTRON_RUN_AS_NODE=1` against the real
desktop profile (`~/.dsh/profiles/desktop`), reports:

```text
layers:  dsh-base, dsh-web-app, @tr1v3r/dsh-proxy, dsh-bash-ucrt64
skipped: []
row bash-ucrt64: name=dsh-bash-ucrt64 disabled=false
row tool-bash:   name=@deepseek-ai/dsh-tool-bash disabled=false
row tool-pwsh:   name=@deepseek-ai/dsh-tool-pwsh disabled=true
```

Not verified here: the retargeted executor serving a live session. That needs
the DSH process restarted so the new composition is mounted.

## Plugin module shape: three loader constraints

Each of these failed in turn, and each surfaces as a different Plugins-panel
error, so they are worth recognising together.

**1. No `export default`.** The Loader unwraps a plugin module with:

```js
unwrapExports(exports) {
  exports = exports.default ?? exports      // <-- takes the default
  if (!exports.__esModule) return exports
  return exports.default ?? exports
}
```

With `export default apply`, the loader takes that bare function and **discards
the named `inject` beside it**. The plugin mounts with no declared inject, so
the first service read throws `cannot get property "shell" without inject`. Ship
only named exports (`apply`, `inject`) so the loader keeps the namespace object.

**2. No plain-object `Config`.** When a `Config` is present, DSH validates the
row against it by calling `Config.validate()`. `Config` must be a native
Schemastery schema — `isNativeConfigSchema` requires
`Symbol.for('schemastery') === true`, a string `type`, and a `meta` object. A
plain object literal is none of those and mounting fails with
`Cannot read properties of undefined (reading 'validate')`.

This bundle cannot build a real schema: `@deepseek-ai/schemastery` is a bare DSH
specifier a profile-linked bundle cannot resolve — the same constraint that
makes this plugin reach the executor through `ctx.shell` instead of importing
`@deepseek-ai/dsh-pwsh-sandbox`. Omitting `Config` entirely is valid, and
`apply()` reads its settings from the raw config object with defaults in
`retargetExecutor`.

**3. Read `ctx.shell` in `apply()`, not in an effect.** Cordis runs an effect via
`runner.execute.call(fiber)` — `this` is the fiber, not the context, and the
plugin's inject scope is not active. Reading `ctx.shell` inside `ctx.effect()`
throws even for a correctly-declared plugin. `apply()` captures `ctx.shell` in
the plugin body and hands the executor to the effect as a closure value; the
effect never touches `ctx`.

## MSYS2 runtime requirement

Restricted mode uses a private Windows object namespace. The DSH Windows ACL
runner loads this plugin's `msys2-namespace.mjs` provider, which describes the
random capability SID, the namespace SDDL, and the child environment; the
runner materializes one namespace per command, adds that SID to the restricted
token, and passes the namespace root handle to the child. The
MSYS2 runtime must be built with `patches/msys2-runtime/0001-dsh-private-object-namespace.patch`;
the patched runtime uses that handle for Cygwin/MSYS shared-object directories.
The environment marker is inert with an unpatched runtime, which still tries
to create `\BaseNamedObjects` entries and fails under `read-only` or
`workspace-write`.

`danger-full-access` bypasses the ACL runner and private namespace and continues
to use the system MSYS2 runtime.

## Rollback

Remove the bundle in **Plugins**, or disable it. dsh-base then restores
`tool-bash` to disabled and `tool-pwsh` to enabled; the shipped executor was
never replaced, so the shell returns to PowerShell unchanged.
