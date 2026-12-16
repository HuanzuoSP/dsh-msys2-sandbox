/**
 * MSYS2 UCRT64 bash executor for DeepSeek Harness (Windows).
 *
 * This module is the independent shell executor mounted inside the
 * `bash-ucrt64` agent preset's isolated realm. It registers its own
 * `ctx.shell` service (it never retargets the host plane's executor), runs
 * commands as `[bashPath, '-c', command]`, builds the UCRT64 environment and
 * wraps confined executions through `ctx.sandbox` with the MSYS2 private
 * object-namespace provider.
 *
 * The executor is a `LocalBashExecutor` subclass: process mechanics, budgets,
 * deadlines, spill-backed output and background reads stay in the shipped
 * implementation; this module owns argv, UCRT64 environment, the private
 * namespace request, runtime verification and sandbox result classification.
 * @module dsh-bash-ucrt64
 */

import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import { SandboxUnavailableError, classifyRunnerFailure, isRunnerSpawnFailure } from '@deepseek-ai/dsh-sandbox'
import { ENVIRONMENT_SECTION, describeShellEnvironment } from './prompt.js'

/** Default MSYS2 UCRT64 shell; a confining argv[0] must be an absolute path. */
export const DEFAULT_BASH_PATH = 'D:\\codex\\msys2-dsh-fresh\\usr\\bin\\bash.exe'

/** Default MSYS2 installation root. */
export const DEFAULT_MSYS2_ROOT = 'D:\\codex\\msys2-dsh-fresh'

/** Marker every DSH-patched msys-2.0.dll contains; an unpatched one does not. */
const PATCHED_RUNTIME_MARKER = Buffer.from('DSH namespace marker')

/** Last verified (mtime,size) per root: a replacement invalidates the cached result. */
const verifiedRoots = new Map()

/** The sandbox-runner provider module that materializes the per-execution namespace. */
const NAMESPACE_PROVIDER = new URL('./msys2-namespace.mjs', import.meta.url).href

/** Namespace environment variables a caller must never choose or forge. */
const FORGED_NAMESPACE_NAMES = [
  'DSH_MSYS2_PRIVATE_NAMESPACE',
  'DSH_MSYS_NAMESPACE_HANDLE',
  'DSH_MSYS_NAMESPACE_SID',
]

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
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .filter((entry) => !prepended.some((dir) => entry.toLowerCase() === dir.toLowerCase()))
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
 * Classify a settled confined run as a file-policy denial.
 * @param exitCode - the settled status; `null` when a signal ended the process.
 * @param stderr - the retained stderr text.
 * @param signatures - the active provider's dialect plus the configured additions.
 * @returns whether the run refused a file effect under the policy.
 */
export function classifiesDenial(exitCode, stderr, signatures) {
  if (exitCode === null) return false
  const lowered = stderr.toLowerCase()
  return signatures.some((signature) => lowered.includes(signature.toLowerCase()))
}

/**
 * Validated executor configuration: the inherited bash budgets plus the MSYS2
 * executor's own settings.
 * @returns validated configuration.
 */
function makeConfig() {
  const inherited = LocalBashExecutor.Config?.dict
  if (inherited === undefined) {
    throw new Error('dsh-bash-ucrt64: @deepseek-ai/dsh-bash-local exposes no Config.dict; cannot build the executor config schema')
  }
  return Schema.object({
    ...inherited,
    bashPath: Schema.string().default(DEFAULT_BASH_PATH),
    msys2Root: Schema.string().default(DEFAULT_MSYS2_ROOT),
    expectedRuntimeSha256: Schema.string().default(''),
    diagnosticLog: Schema.string().default(''),
    promptSection: Schema.boolean().default(true),
    denialSignatureAdditions: Schema.array(Schema.string()).default(['os error 5']),
  })
}

/** Validated executor config schema. */
export const Config = makeConfig()

/**
 * Require an absolute Windows path for `argv[0]` (the sandbox runner treats it
 * as a trusted absolute executable).
 * @param value - configured value.
 * @param name - config field name, for diagnostics.
 * @returns the path unchanged.
 */
function requireAbsolute(value, name) {
  if (typeof value !== 'string' || !win32.isAbsolute(value)) {
    throw new Error(`dsh-bash-ucrt64: ${name} must be an absolute Windows path, received ${JSON.stringify(value)}`)
  }
  return value
}

/** Normalize a configuration root by dropping trailing separators. */
function normalizeRoot(value) {
  return String(value ?? DEFAULT_MSYS2_ROOT).replace(/[\\/]+$/, '')
}

/** Remove the namespace environment variables a caller could forge. */
function stripForgedNamespace(env) {
  for (const name of FORGED_NAMESPACE_NAMES) delete env[name]
}

/**
 * Windows MSYS2 UCRT64 bash executor over `ctx.subprocess`.
 *
 * Every command runs the configured bash engine as `bashPath -c <command>`;
 * a confined file policy wraps that exact argv through `ctx.sandbox`, and
 * `danger-full-access` spawns it unconfined while still reporting the mode.
 */
export class Ucrt64BashExecutor extends LocalBashExecutor {
  static inject = ['subprocess', 'sandbox', 'sandboxPolicy', 'systemPrompt']

  static Config = Config

  constructor(ctx, config) {
    super(ctx, config)
    this.mode = ctx.sandboxPolicy.defaultMode
    this.processFacts = new Map()
    this.didLogResolve = false
    if (config.promptSection) {
      ctx.effect(
        () =>
          ctx.systemPrompt.section({
            name: ENVIRONMENT_SECTION,
            order: ctx.systemPrompt.getSectionOrder('TOOL_BASH'),
            text: () => describeShellEnvironment(),
          }),
        'dsh-bash-ucrt64: shell environment section',
      )
    }
  }

  /** The configured default mode — the capability fact the tool layer reads. */
  get sandboxMode() {
    return this.mode
  }

  /** Absolute MSYS2 bash engine path, for terminal rows in the same realm. */
  get enginePath() {
    return this.config.bashPath
  }

  /** Interactive engine arguments; empty selects the bash dialect defaults. */
  get engineArgs() {
    return []
  }

  /**
   * Resolve a request: build the UCRT64 environment, strip forged namespace
   * variables, stamp the per-call sandbox policy and request the private
   * namespace for confined modes.
   * @param request - the caller's shell request.
   * @returns the fully-specified spec.
   */
  resolve(request) {
    const bashPath = requireAbsolute(this.config.bashPath, 'bashPath')
    const msys2Root = normalizeRoot(this.config.msys2Root)
    const spec = super.resolve(request)
    const env = { ...ucrt64Env(msys2Root, process.env.PATH), ...(spec.env ?? {}) }
    const dshEnv = { ...(spec.dshEnv ?? {}) }
    stripForgedNamespace(env)
    stripForgedNamespace(dshEnv)
    // A partial indexed git config inherited from the host can make every git
    // command fail; keep the confined shell on an empty indexed config.
    env.GIT_CONFIG_COUNT = '0'

    let sandboxPolicy = request.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    if (sandboxPolicy !== undefined) {
      const { privateNamespaceProvider: _callerProvided, ...policy } = sandboxPolicy
      if (policy.mode === 'read-only' || policy.mode === 'workspace-write') {
        assertPatchedRuntime(msys2Root, this.config.expectedRuntimeSha256)
        sandboxPolicy = { ...policy, privateNamespaceProvider: NAMESPACE_PROVIDER }
      } else {
        sandboxPolicy = policy
      }
    }

    const diagnosticLog = this.config.diagnosticLog
    if (!this.didLogResolve && typeof diagnosticLog === 'string' && diagnosticLog.length > 0) {
      this.didLogResolve = true
      try {
        const mode = sandboxPolicy?.mode ?? 'unset'
        const namespace = sandboxPolicy?.privateNamespaceProvider ?? 'unset'
        const prefix = env.MSYSTEM_PREFIX ?? '<unset>'
        writeFileSync(
          diagnosticLog,
          '[' + new Date().toISOString() + '] resolve bashPath=' + bashPath + ' msys2Root=' + msys2Root + ' mode=' + mode + ' privateNamespaceProvider=' + namespace + ' MSYSTEM_PREFIX=' + prefix + '\n',
          { flag: 'a' },
        )
      } catch {
        // Diagnostics must never affect command execution.
      }
    }

    return { ...spec, env, dshEnv, ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }) }
  }

  /**
   * Run one command through MSYS2 bash under its resolved file policy.
   * @param spec - a resolved spec from {@link resolve}.
   * @returns the live execution handle.
   */
  async execute(spec) {
    const argv = [this.config.bashPath, '-c', spec.command]
    const policy = spec.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    if (policy === undefined || policy.mode === 'danger-full-access') {
      const mode = policy?.mode ?? 'danger-full-access'
      return Ucrt64BashExecutor.decorateResult(await this.executeArgv(spec, argv), (result) => ({
        ...result,
        sandbox: { mode, denied: false },
      }))
    }
    const mode = policy.mode
    let confined
    const execution = await this.executeArgv(
      spec,
      async (signal) => {
        const prepared = await this.ctx.sandbox.confine(argv, { ...policy, mode }, signal)
        signal.throwIfAborted()
        confined = prepared
        return prepared.argv
      },
      (process) => {
        if (confined !== undefined) {
          this.processFacts.set(process, {
            mode,
            enforcement: confined.enforcement,
            denialSignatures: [...confined.denialSignatures, ...this.config.denialSignatureAdditions],
            runnerFailureRules: confined.runnerFailureRules,
            runnerProgram: confined.argv[0] ?? argv[0],
            workdir: spec.workdir,
          })
        }
      },
    )
    return Ucrt64BashExecutor.decorateResult(
      execution,
      (result) => {
        if (confined === undefined) return { ...result, sandbox: { mode, denied: false } }
        const runnerFailure = classifyRunnerFailure(result.exitCode, result.stderr.text, confined.runnerFailureRules)
        if (runnerFailure !== undefined) throw new SandboxUnavailableError(mode, runnerFailure.detail)
        return {
          ...result,
          sandbox: {
            mode,
            denied: classifiesDenial(result.exitCode, result.stderr.text, [...confined.denialSignatures, ...this.config.denialSignatureAdditions]),
            enforcement: confined.enforcement,
          },
        }
      },
      (error) => {
        if (spec.signal?.aborted === true) spec.signal.throwIfAborted()
        if (confined !== undefined && isRunnerSpawnFailure(error, confined.argv[0], spec.workdir)) {
          throw new SandboxUnavailableError(mode, String(error))
        }
        throw error
      },
    )
  }

  /**
   * Stamp per-process sandbox facts before `done` settles.
   * @param proc - the settled process handle.
   * @param stderr - the retained stderr tail used for settlement classification.
   * @param providerRejected - whether the subprocess promise rejected without a direct outcome.
   * @param providerError - the provider rejection reason, when any.
   */
  onProcessDone(proc, stderr, providerRejected, providerError) {
    const facts = this.processFacts.get(proc)
    if (facts !== undefined) {
      this.processFacts.delete(proc)
      const runnerFailed = providerRejected
        ? isRunnerSpawnFailure(providerError, facts.runnerProgram, facts.workdir)
        : classifyRunnerFailure(proc.exitCode, stderr, facts.runnerFailureRules) !== undefined
      proc.sandbox = {
        mode: facts.mode,
        denied: !runnerFailed && classifiesDenial(proc.exitCode, stderr, facts.denialSignatures),
        enforcement: facts.enforcement,
        ...(runnerFailed ? { runnerFailed } : {}),
      }
    }
    super.onProcessDone(proc, stderr, providerRejected, providerError)
  }

  /**
   * Decorate the handle's foreground projection in place, memoized once.
   * @param execution - the handle to decorate.
   * @param map - success projection.
   * @param mapError - rejection projection.
   * @returns the same handle with its `result()` projection replaced.
   */
  static decorateResult(execution, map, mapError) {
    const base = execution.result.bind(execution)
    let decorated
    execution.result = () => {
      decorated ??= base().then(map, mapError)
      return decorated
    }
    return execution
  }
}

export { ENVIRONMENT_SECTION }
export default Ucrt64BashExecutor
