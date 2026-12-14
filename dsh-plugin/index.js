/**
 * MSYS2 UCRT64 sandboxed bash executor for DeepSeek Harness (Windows).
 *
 * Why this exists: dsh-base disables `@deepseek-ai/dsh-bash-sandbox` on win32
 * and mounts `@deepseek-ai/dsh-pwsh-sandbox` as `ctx.shell` instead. The two
 * classes are structural twins; the only behavioral difference is the argv
 * shape emitted by the inherited `argv()` hook. `PwshLocalExecutor.argv()` is
 * `[pwshPath, -NoLogo, -NoProfile, -NonInteractive, -Command, command]`, which
 * is what makes a bash process impossible to run through it.
 *
 * WHY THE SHIPPED PWSH EXECUTOR STAYS MOUNTED: rather than importing
 * `@deepseek-ai/dsh-pwsh-sandbox` (which a workspace bundle cannot resolve on
 * its own — bare DSH package names only resolve from the installation graph),
 * this module is a Cordis plugin that keeps the shipped `pwsh-sandbox` row
 * mounted and reconfigures it. The executor there is the sandboxed PowerShell
 * executor; pointing its `pwshPath` at MSYS2 bash is not enough on its own,
 * because its inherited `argv()` hardcodes `-NoLogo -NoProfile ...`, which bash
 * rejects (`-N: invalid option`).
 *
 * So this plugin patches the MOUNTED executor instance in place at runtime:
 * it replaces `argv()` on the live object so `confine()` (which calls
 * `this.argv(spec)` before `ctx.sandbox.confine(...)`) wraps
 * `bash.exe -c <command>`, and it wraps `resolve()` so the spawn env carries
 * the UCRT64 environment. Everything else — confinement, denial
 * classification, runner-failure handling, output spilling, deadlines,
 * background jobs — is the shipped implementation, untouched.
 *
 * @module dsh-bash-ucrt64
 */

import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Default MSYS2 UCRT64 shell; a confining argv[0] must be an absolute path. */
export const DEFAULT_BASH_PATH = 'D:\\codex\\msys2-dsh-fresh\\usr\\bin\\bash.exe'

/** Default MSYS2 installation root. */
export const DEFAULT_MSYS2_ROOT = 'D:\\codex\\msys2-dsh-fresh'

/** Marker every DSH-patched msys-2.0.dll contains; an unpatched one does not. */
const PATCHED_RUNTIME_MARKER = Buffer.from('DSH namespace marker')

/** Last verified (mtime,size) per root: a replacement invalidates the cached result. */
const verifiedRoots = new Map()

/**
 * Fail closed when the configured root's runtime is not the DSH-patched build.
 * A package manager that replaced `usr/bin/msys-2.0.dll` would otherwise turn
 * every sandboxed command into a confusing `couldn't create signal pipe`.
 * @param msys2Root - MSYS2 installation root.
 * @param expectedSha256 - optional exact DLL hash; when absent, the patch marker is checked.
 * @throws when the DLL is missing, has another hash, or lacks the patch marker.
 */
export function assertPatchedRuntime(msys2Root, expectedSha256) {
  const dllPath = join(msys2Root, 'usr', 'bin', 'msys-2.0.dll')
  const key = `${dllPath}\0${expectedSha256 ?? ''}`
  let bytes
  let stamp
  try {
    const stat = statSync(dllPath)
    stamp = `${stat.mtimeMs}:${stat.size}`
    if (verifiedRoots.get(key) === stamp) return
    bytes = readFileSync(dllPath)
  } catch (error) {
    throw new Error(`DSH runtime check: cannot read ${dllPath} (${error instanceof Error ? error.message : String(error)})`)
  }
  if (expectedSha256) {
    const actual = createHash('sha256').update(bytes).digest('hex')
    if (actual !== expectedSha256) {
      throw new Error(`DSH runtime check: ${dllPath} is sha256 ${actual}, expected ${expectedSha256}. Re-run the runtime build/deploy task before using this shell.`)
    }
  } else if (!bytes.includes(PATCHED_RUNTIME_MARKER)) {
    throw new Error(`DSH runtime check: ${dllPath} is not the DSH-patched MSYS2 runtime (patch marker missing). Re-run the runtime build/deploy task before using this shell.`)
  }
  verifiedRoots.set(key, stamp)
}

/**
 * Build the environment a fresh non-login `bash -c` needs to behave as the
 * UCRT64 environment: the MSYSTEM selector, the UCRT64 and MSYS2 bin
 * directories ahead of the inherited PATH, and GOROOT for the trimmed Go.
 * The private-namespace request is carried as sandbox-policy metadata only
 * when DSH resolved a confined sandbox policy; danger-full-access uses the
 * system namespace.
 * @param msys2Root - MSYS2 installation root.
 * @param inheritedPath - the parent process PATH (may be undefined).
 * @returns environment entries merged over the inherited environment.
 */
export function ucrt64Env(msys2Root, inheritedPath) {
  const root = String(msys2Root ?? DEFAULT_MSYS2_ROOT).replace(/[\\/]+$/, '')
  const mingwPrefix = `${root.replace(/\\/g, '/')}/ucrt64`
  const prepended = [`${root}\\ucrt64\\bin`, `${root}\\usr\\bin`]
  const remainder = (inheritedPath ?? '')
    .split(';')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
    .filter(entry => !prepended.some(dir => entry.toLowerCase() === dir.toLowerCase()))
  return {
    MSYSTEM: 'UCRT64',
    MSYSTEM_PREFIX: mingwPrefix,
    MINGW_PREFIX: mingwPrefix,
    MINGW_CHOST: 'x86_64-w64-mingw32',
    MINGW_PACKAGE_PREFIX: 'mingw-w64-ucrt-x86_64',
    CHERE_INVOKING: '1',
    MSYS2_PATH_TYPE: 'inherit',
    GOROOT: `${root.replace(/\\/g, '/')}/ucrt64/lib/go`,
    PATH: [...prepended, ...remainder].join(';'),
  }
}

/**
 * Retarget one mounted shell executor at MSYS2 bash.
 * @param executor - the live `ctx.shell` instance (the shipped sandboxed pwsh
 *   executor), or undefined when no executor is mounted yet.
 * @param config - `bashPath` and `msys2Root` from the row.
 * @returns a disposer that restores the original methods.
 */
export function retargetExecutor(executor, config) {
  const bashPath = config.bashPath ?? config.pwshPath ?? DEFAULT_BASH_PATH
  const msys2Root = config.msys2Root ?? DEFAULT_MSYS2_ROOT

  // The confining executor resolves `pwshPath` through its own getter; making
  // the configured value the bash path keeps `argv()[0]` absolute and trusted.
  try {
    executor.config.pwshPath?.set?.(bashPath)
  } catch {
    // A non-configurable slot is fine: argv() below reads the path directly.
  }

  const originalArgv = executor.argv.bind(executor)
  const originalResolve = executor.resolve.bind(executor)
  let didLogResolve = false

  executor.argv = function argv(spec) {
    void originalArgv
    return [bashPath, '-c', spec.command]
  }
  executor.resolve = function resolve(request) {
    const spec = originalResolve(request)
    const base = ucrt64Env(msys2Root, process.env.PATH)
    const env = { ...base, ...(spec.env ?? {}) }
    const dshEnv = { ...(spec.dshEnv ?? {}) }
    // User-controlled env values must never choose or forge the namespace
    // capability. The ACL runner learns this requirement from the typed
    // sandbox policy and injects the marker and inherited handle at spawn time.
    delete env.DSH_MSYS2_PRIVATE_NAMESPACE
    delete env.DSH_MSYS_NAMESPACE_HANDLE
    delete env.DSH_MSYS_NAMESPACE_SID
    delete dshEnv.DSH_MSYS2_PRIVATE_NAMESPACE
    delete dshEnv.DSH_MSYS_NAMESPACE_HANDLE
    delete dshEnv.DSH_MSYS_NAMESPACE_SID
    // The host can export a partial indexed git config (COUNT plus VALUE without
    // KEY_0), and a downstream sanitizer may strip KEY_* names, so the child
    // cannot be repaired from process.env. A partial count makes every git
    // command fail with "missing config key GIT_CONFIG_KEY_0", so the confined
    // shell always starts from an empty indexed config; stale VALUE_*/KEY_*
    // entries are ignored while the count is 0.
    env.GIT_CONFIG_COUNT = '0'
    // Only a confining policy gets a provider; the sandbox runner loads it and
    // materializes the namespace (see msys2-namespace.mjs).
    const namespaceProvider = new URL('./msys2-namespace.mjs', import.meta.url).href
    let sandboxPolicy = spec.sandboxPolicy
    if (sandboxPolicy !== undefined) {
      const { privateNamespaceProvider: _callerProvided, ...policy } = sandboxPolicy
      sandboxPolicy = policy.mode === 'read-only' || policy.mode === 'workspace-write'
        ? { ...policy, privateNamespaceProvider: namespaceProvider }
        : policy
    }
    // Log one sanitized resolution record to distinguish an inactive bundle from
    // an executor path that drops the plugin-provided environment or policy.
    const diagnosticLog = config.diagnosticLog
    if (!didLogResolve && typeof diagnosticLog === 'string' && diagnosticLog.length > 0) {
      didLogResolve = true
      try {
        const mode = spec.sandboxPolicy?.mode ?? 'unset'
        const namespace = sandboxPolicy?.privateNamespaceProvider ?? 'unset'
        const prefix = env.MSYSTEM_PREFIX ?? '<unset>'
        writeFileSync(diagnosticLog, '[' + new Date().toISOString() + '] resolve bashPath=' + bashPath + ' msys2Root=' + msys2Root + ' mode=' + mode + ' privateNamespaceProvider=' + namespace + ' MSYSTEM_PREFIX=' + prefix + '\n', { flag: 'a' })
      } catch {
        // Diagnostics must never affect command execution.
      }
    }
    // Confined runs need the patched runtime; fail here, before spawn, rather
    // than letting every command die inside the loader with a signal-pipe error.
    if (sandboxPolicy?.mode === 'read-only' || sandboxPolicy?.mode === 'workspace-write') {
      assertPatchedRuntime(msys2Root, config.expectedRuntimeSha256)
    }
    return { ...spec, env, dshEnv, ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }) }
  }

  return () => {
    executor.argv = originalArgv
    executor.resolve = originalResolve
  }
}

/**
 * Cordis plugin entry. `inject` guarantees `shell` is available before this
 * runs, so the mounted executor is retargeted immediately and the patch is
 * reverted with the plugin fiber.
 *
 * `ctx.shell` MUST be read here, in the plugin body — not inside the
 * `ctx.effect()` callback. Cordis runs an effect body with the fiber as `this`
 * and without the plugin's service scope, so a `ctx.shell` read there throws
 * `cannot get property "shell" without inject` and the whole effect fails. The
 * executor is captured once here and handed to the effect as a closure value.
 * @param ctx - Cordis context.
 * @param config - `bashPath`, `msys2Root`, and an optional `enabled` flag.
 */
export function apply(ctx, config = {}) {
  if (config.enabled === false) return

  const executor = ctx.shell
  if (executor === undefined) {
    throw new Error('bash-ucrt64: ctx.shell is unavailable, so the executor cannot be retargeted')
  }

  // Diagnostic breadcrumb: the plugin proves it applied even when no UI shows
  // the loader tree. Failure to write must never break plugin activation.
  try {
    const log = config.diagnosticLog
    if (typeof log === 'string' && log.length > 0) {
      const stamp = new Date().toISOString()
      const kind = executor.constructor?.name ?? 'anonymous'
      writeFileSync(log, `[${stamp}] apply shell=${kind} argv=${typeof executor.argv}\n`, { flag: 'a' })
    }
  } catch {
    // A read-only or missing path is not a reason to fail activation.
  }

  // Registering the effect inside the plugin fiber ties the revert to this
  // plugin's lifetime: replacing `argv`/`resolve` on the live executor is
  // undone on unload, so disabling the bundle restores PowerShell. The effect
  // closes over `executor`; it does not touch `ctx` at all.
  ctx.effect(() => retargetExecutor(executor, config))
}

export const inject = ['shell']

// NO `Config` export. A plugin's `Config` must be a native Schemastery schema
// (`Schema.object({...})` — it carries `Symbol.for('schemastery')` and a
// `.meta`), and DSH validates rows against it with `Config.validate()`. A plain
// object literal is not that, and mounting it fails with
// `Cannot read properties of undefined (reading 'validate')`.
//
// This module cannot build a real schema either: `@deepseek-ai/schemastery` is
// a bare DSH specifier that a profile-linked bundle cannot resolve (same reason
// this plugin reaches the executor through `ctx.shell` instead of importing
// `@deepseek-ai/dsh-pwsh-sandbox`). Omitting `Config` entirely is valid — the
// loader then skips schema validation, and `apply()` reads its settings from the
// raw config object, defaulting `bashPath` / `msys2Root` in `retargetExecutor`.

// NO `export default`. Cordis's loader unwraps a module with
// `exports = exports.default ?? exports`, so a default export makes the loader
// take that bare value and DISCARD the named `inject` beside it. The plugin then
// mounts with no declared inject, and the first `ctx.shell` read throws
// `cannot get property "shell" without inject`. Leaving only the named exports
// makes the loader use the namespace object, which carries `apply` and `inject`.
