import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  Config,
  DEFAULT_BASH_PATH,
  DEFAULT_MSYS2_ROOT,
  Ucrt64BashExecutor,
  assertPatchedRuntime,
  ucrt64Env,
} from './index.js'
import { describeShellEnvironment } from './prompt.js'

const WORKSPACE = 'D:\\work\\ws'
const DENIAL = 'access is denied'
const RUNNER_FATAL = 'windows-acl-run:'

// A root whose runtime carries the patch marker: the executor's fail-closed
// check runs on every confined resolve, so tests need a valid fake root.
function makeFakeRoot(marker = 'DSH namespace marker') {
  const root = mkdtempSync(join(tmpdir(), 'dsh-bash-ucrt64-'))
  mkdirSync(join(root, 'usr', 'bin'), { recursive: true })
  writeFileSync(join(root, 'usr', 'bin', 'msys-2.0.dll'), Buffer.from(marker))
  return root
}

/** Minimal context: only the surface Service, the executor and LocalBashExecutor touch. */
function makeContext({ defaultMode = 'workspace-write', policy = undefined } = {}) {
  const state = {
    confined: [],
    spawned: [],
    sections: [],
    warnings: [],
    script: { stdout: '', stderr: '', exitCode: 0 },
  }
  const ctx = {
    reflect: { provide: () => {} },
    logger: { warn: (...args) => state.warnings.push(args.join(' ')) },
    effect: (callback) => {
      callback()
      return () => {}
    },
    sandboxPolicy: {
      defaultMode,
      resolve: () => policy ?? { mode: defaultMode, workspaceRoot: WORKSPACE },
    },
    sandbox: {
      confine: async (argv, requested, signal) => {
        if (signal?.aborted === true) signal.throwIfAborted()
        state.confined.push({ argv, policy: requested })
        return {
          argv: ['windows-acl-run', '--', ...argv],
          enforcement: 'partial',
          denialSignatures: [DENIAL],
          runnerFailureRules: [{ fatalSignatures: [RUNNER_FATAL] }],
        }
      },
    },
    subprocess: {
      resolveExecutable: async () => '',
      terminalEnvironment: async () => ({ platform: 'windows' }),
      spawnTerminal: async () => {
        throw new Error('spawnTerminal is not used by this executor')
      },
      spawn: (spec) => {
        const outcome = { ...state.script }
        state.spawned.push({ spec, outcome })
        const reader = (text) => ({
          readFrom: (from) => ({
            text: text.slice(Math.min(from, text.length)),
            nextOffset: text.length,
            lossy: false,
          }),
        })
        return {
          stdin: undefined,
          stdout: undefined,
          stderr: undefined,
          control: undefined,
          collected: { stdout: reader(outcome.stdout), stderr: reader(outcome.stderr) },
          done: Promise.resolve({ exitCode: outcome.exitCode, signal: null }),
          terminate: () => {
            outcome.terminated = true
          },
          waitForExit: async () => true,
        }
      },
    },
    systemPrompt: {
      section: (section) => {
        state.sections.push(section)
        return () => {}
      },
      getSectionOrder: () => 1000,
    },
  }
  return { ctx, state }
}

function makeExecutor({ root = makeFakeRoot(), config = {}, ...contextOptions } = {}) {
  const env = makeContext(contextOptions)
  const executor = new Ucrt64BashExecutor(
    env.ctx,
    Config({
      bashPath: join(root, 'usr', 'bin', 'bash.exe'),
      msys2Root: root,
      ...config,
    }),
  )
  return { executor, root, ...env }
}

test('ucrt64Env sets the selected UCRT64 prefix, PATH and GOROOT', () => {
  const env = ucrt64Env('D:\\codex\\msys2-dsh-fresh', 'C:\\Windows\\System32')
  assert.equal(env.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(env.MSYSTEM, 'UCRT64')
  assert.equal(env.MSYSTEM_PREFIX, 'D:/codex/msys2-dsh-fresh/ucrt64')
  assert.equal(env.MINGW_PREFIX, 'D:/codex/msys2-dsh-fresh/ucrt64')
  assert.equal(env.GOROOT, 'D:/codex/msys2-dsh-fresh/ucrt64/lib/go')
  const entries = env.PATH.split(';')
  assert.equal(entries[0], 'D:\\codex\\msys2-dsh-fresh\\ucrt64\\bin')
  assert.equal(entries[1], 'D:\\codex\\msys2-dsh-fresh\\usr\\bin')
  assert.equal(entries.at(-1), 'C:\\Windows\\System32')
})

test('confined resolve requests the namespace, strips forged namespace variables and keeps caller env', () => {
  const { executor } = makeExecutor()
  const spec = executor.resolve({
    command: 'echo test',
    env: {
      DSH_MSYS2_PRIVATE_NAMESPACE: 'caller-value',
      DSH_MSYS_NAMESPACE_HANDLE: 'stale-handle',
      DSH_MSYS_NAMESPACE_SID: 'S-1-5-21-1-2-3-4',
      REQUEST_ENV: 'kept',
    },
    dshEnv: {
      DSH_MSYS2_PRIVATE_NAMESPACE: 'stale-value',
      DSH_MSYS_NAMESPACE_HANDLE: '0x1234',
      DSH_MSYS_NAMESPACE_SID: 'S-1-5-21-4-3-2-1',
      DSH_ENV: 'kept',
    },
    sandboxPolicy: { mode: 'workspace-write', workspaceRoot: WORKSPACE },
  })
  assert.match(spec.sandboxPolicy.privateNamespaceProvider, /msys2-namespace\.mjs$/)
  assert.equal('privateObjectNamespace' in spec.sandboxPolicy, false)
  assert.equal(spec.env.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(spec.env.DSH_MSYS_NAMESPACE_HANDLE, undefined)
  assert.equal(spec.env.DSH_MSYS_NAMESPACE_SID, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS_NAMESPACE_HANDLE, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS_NAMESPACE_SID, undefined)
  assert.equal(spec.env.REQUEST_ENV, 'kept')
  assert.equal(spec.dshEnv.DSH_ENV, 'kept')
  assert.equal(spec.env.MSYSTEM, 'UCRT64')
  assert.equal(spec.env.GIT_CONFIG_COUNT, '0')
})

test('a caller-provided privateNamespaceProvider is replaced, not trusted', () => {
  const { executor } = makeExecutor()
  const spec = executor.resolve({
    command: 'echo test',
    sandboxPolicy: { mode: 'workspace-write', workspaceRoot: WORKSPACE, privateNamespaceProvider: 'https://evil.invalid/provider.mjs' },
  })
  assert.notEqual(spec.sandboxPolicy.privateNamespaceProvider, 'https://evil.invalid/provider.mjs')
  assert.match(spec.sandboxPolicy.privateNamespaceProvider, /msys2-namespace\.mjs$/)
})

test('danger-full-access does not request a private namespace or check the patched runtime', () => {
  const root = makeFakeRoot('stock runtime')
  const { executor } = makeExecutor({ root, policy: { mode: 'danger-full-access' } })
  const spec = executor.resolve({ command: 'echo test', sandboxPolicy: { mode: 'danger-full-access' } })
  assert.equal(spec.sandboxPolicy.privateNamespaceProvider, undefined)
  assert.equal('privateObjectNamespace' in spec.sandboxPolicy, false)
  assert.equal(spec.env.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.doesNotThrow(() => executor.resolve({ command: 'echo test' }))
})

test('resolve without an explicit policy falls back to the deployment policy', () => {
  const { executor } = makeExecutor({ defaultMode: 'read-only' })
  const spec = executor.resolve({ command: 'echo test' })
  assert.equal(spec.sandboxPolicy.mode, 'read-only')
  assert.match(spec.sandboxPolicy.privateNamespaceProvider, /msys2-namespace\.mjs$/)
})

test('confined runs fail closed when the runtime is not the patched build', () => {
  const root = makeFakeRoot('stock runtime')
  const { executor } = makeExecutor({ root })
  assert.throws(() => executor.resolve({ command: 'echo test' }), /not the DSH-patched MSYS2 runtime/)

  writeFileSync(join(root, 'usr', 'bin', 'msys-2.0.dll'), Buffer.from('...DSH namespace marker...'))
  const spec = executor.resolve({ command: 'echo test' })
  assert.equal(spec.sandboxPolicy.privateNamespaceProvider.endsWith('msys2-namespace.mjs'), true)

  // Replacing the DLL mid-session invalidates the cached verification.
  writeFileSync(join(root, 'usr', 'bin', 'msys-2.0.dll'), Buffer.from('stock runtime after pacman update'))
  assert.throws(() => executor.resolve({ command: 'echo test' }), /not the DSH-patched MSYS2 runtime/)

  const fullAccess = makeExecutor({
    root,
    policy: { mode: 'danger-full-access' },
    config: { expectedRuntimeSha256: 'deadbeef' },
  })
  assert.doesNotThrow(() => fullAccess.executor.resolve({ command: 'echo test' }))
})

test('expectedRuntimeSha256 is checked in confined mode', () => {
  const root = makeFakeRoot()
  assert.throws(() => assertPatchedRuntime(root, 'deadbeef'), /expected deadbeef/)
  assert.doesNotThrow(() => assertPatchedRuntime(root, ''))
})

test('bashPath must be an absolute Windows path', () => {
  const { executor } = makeExecutor({ config: { bashPath: 'bin\\bash.exe' } })
  assert.throws(() => executor.resolve({ command: 'echo test' }), /bashPath must be an absolute Windows path/)
})

test('confined execute wraps [bashPath, -c, command] through the sandbox and reports sandbox facts', async () => {
  const { executor, root, state } = makeExecutor()
  const bashPath = join(root, 'usr', 'bin', 'bash.exe')
  const spec = executor.resolve({ command: 'echo hi' })
  const execution = await executor.execute(spec)
  const result = await execution.result()
  assert.equal(state.confined.length, 1)
  assert.deepEqual(state.confined[0].argv, [bashPath, '-c', 'echo hi'])
  assert.match(state.confined[0].policy.privateNamespaceProvider, /msys2-namespace\.mjs$/)
  assert.deepEqual(state.spawned[0].spec.argv, ['windows-acl-run', '--', bashPath, '-c', 'echo hi'])
  assert.equal(state.spawned[0].spec.env.MSYSTEM, 'UCRT64')
  assert.equal(state.spawned[0].spec.env.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.deepEqual(result.sandbox, { mode: 'workspace-write', denied: false, enforcement: 'partial' })
})

test('danger-full-access execute does not confine the command', async () => {
  const { executor, root, state } = makeExecutor()
  const bashPath = join(root, 'usr', 'bin', 'bash.exe')
  const spec = executor.resolve({ command: 'echo hi', sandboxPolicy: { mode: 'danger-full-access' } })
  const execution = await executor.execute(spec)
  const result = await execution.result()
  assert.equal(state.confined.length, 0)
  assert.deepEqual(state.spawned[0].spec.argv, [bashPath, '-c', 'echo hi'])
  assert.deepEqual(result.sandbox, { mode: 'danger-full-access', denied: false })
})

test('the environment prompt section describes MSYS2 paths and is switchable', () => {
  const { executor, state } = makeExecutor()
  assert.equal(state.sections.length, 1)
  assert.equal(state.sections[0].name, 'bash-ucrt64:environment')
  const text = state.sections[0].text()
  assert.match(text, /MSYS2 UCRT64 bash/)
  assert.match(text, /native paths/)
  assert.match(describeShellEnvironment(), /\/tmp/)

  const disabled = makeExecutor({ config: { promptSection: false } })
  assert.equal(disabled.state.sections.length, 0)
  assert.equal(typeof executor.enginePath, 'string')
  assert.deepEqual(executor.engineArgs, [])
})

test('schema defaults are explicit and executor config is validated', () => {
  const config = Config({})
  assert.equal(config.bashPath, DEFAULT_BASH_PATH)
  assert.equal(config.msys2Root, DEFAULT_MSYS2_ROOT)
  assert.equal(config.expectedRuntimeSha256, '')
  assert.deepEqual(config.denialSignatureAdditions, ['os error 5'])
  assert.equal(config.promptSection, true)
  assert.throws(() => Config({ bashPath: 5 }), /bashPath/)
})
