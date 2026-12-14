import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { retargetExecutor, ucrt64Env } from './index.js'

// A root whose runtime carries the patch marker: the plugin's fail-closed
// check runs on every confined resolve, so tests need a valid fake root.
const FAKE_ROOT = mkdtempSync(join(tmpdir(), 'dsh-bash-ucrt64-'))
mkdirSync(join(FAKE_ROOT, 'usr', 'bin'), { recursive: true })
writeFileSync(join(FAKE_ROOT, 'usr', 'bin', 'msys-2.0.dll'), Buffer.from('DSH namespace marker'))

function executorFor(policyMode) {
  const executor = {
    config: { pwshPath: { set() {} } },
    argv() { return ['pwsh', '-Command', 'original'] },
    resolve() {
      return {
        command: 'echo test',
        env: { DSH_MSYS2_PRIVATE_NAMESPACE: 'caller-value', DSH_MSYS_NAMESPACE_HANDLE: 'stale-handle', DSH_MSYS_NAMESPACE_SID: 'S-1-5-21-1-2-3-4', REQUEST_ENV: 'kept' },
        dshEnv: { DSH_MSYS2_PRIVATE_NAMESPACE: 'stale-value', DSH_MSYS_NAMESPACE_HANDLE: '0x1234', DSH_MSYS_NAMESPACE_SID: 'S-1-5-21-4-3-2-1', DSH_ENV: 'kept' },
        sandboxPolicy: policyMode === undefined ? undefined : { mode: policyMode },
      }
    },
  }
  return executor
}

test('ucrt64Env sets the selected UCRT64 installation prefix explicitly', () => {
  const env = ucrt64Env('D:\\codex\\msys2-dsh-fresh', 'C:\\Windows\\System32')
  assert.equal(env.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(env.MSYSTEM, 'UCRT64')
  assert.equal(env.MSYSTEM_PREFIX, 'D:/codex/msys2-dsh-fresh/ucrt64')
  assert.equal(env.MINGW_PREFIX, 'D:/codex/msys2-dsh-fresh/ucrt64')
})

test('confined commands request the namespace from the sandbox runner and discard caller handles', () => {
  const executor = executorFor('workspace-write')
  retargetExecutor(executor, { bashPath: join(FAKE_ROOT, 'usr', 'bin', 'bash.exe'), msys2Root: FAKE_ROOT })
  const spec = executor.resolve({})
  assert.match(spec.sandboxPolicy.privateNamespaceProvider, /msys2-namespace\.mjs$/)
  assert.equal('privateObjectNamespace' in spec.sandboxPolicy, false)
  assert.equal(spec.env.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(spec.env.DSH_MSYS_NAMESPACE_HANDLE, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS_NAMESPACE_HANDLE, undefined)
  assert.equal(spec.env.DSH_MSYS_NAMESPACE_SID, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS_NAMESPACE_SID, undefined)
  assert.equal(spec.env.REQUEST_ENV, 'kept')
  assert.equal(spec.dshEnv.DSH_ENV, 'kept')
})

test('danger-full-access does not request a private namespace', () => {
  const executor = executorFor('danger-full-access')
  retargetExecutor(executor, { bashPath: join(FAKE_ROOT, 'usr', 'bin', 'bash.exe'), msys2Root: FAKE_ROOT })
  const spec = executor.resolve({})
  assert.equal(spec.sandboxPolicy.privateNamespaceProvider, undefined)
  assert.equal('privateObjectNamespace' in spec.sandboxPolicy, false)
  assert.equal(spec.env.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(spec.env.DSH_MSYS_NAMESPACE_HANDLE, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS_NAMESPACE_HANDLE, undefined)
  assert.equal(spec.env.DSH_MSYS_NAMESPACE_SID, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS_NAMESPACE_SID, undefined)
})

test('unconfined commands discard any inherited private namespace handle', () => {
  const executor = executorFor(undefined)
  retargetExecutor(executor, { bashPath: join(FAKE_ROOT, 'usr', 'bin', 'bash.exe'), msys2Root: FAKE_ROOT })
  const spec = executor.resolve({})
  assert.equal(spec.env.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS2_PRIVATE_NAMESPACE, undefined)
  assert.equal(spec.env.DSH_MSYS_NAMESPACE_HANDLE, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS_NAMESPACE_HANDLE, undefined)
  assert.equal(spec.env.DSH_MSYS_NAMESPACE_SID, undefined)
  assert.equal(spec.dshEnv.DSH_MSYS_NAMESPACE_SID, undefined)
})


test('confined runs fail closed when the runtime is not the patched build', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'dsh-runtime-check-'))
  mkdirSync(join(root, 'usr', 'bin'), { recursive: true })

  const executor = executorFor('workspace-write')
  retargetExecutor(executor, { bashPath: join(root, 'usr', 'bin', 'bash.exe'), msys2Root: root })
  // Unpatched runtime (no patch marker) must be rejected before spawn.
  writeFileSync(join(root, 'usr', 'bin', 'msys-2.0.dll'), Buffer.from('stock runtime'))
  assert.throws(() => executor.resolve({}), /not the DSH-patched MSYS2 runtime/)

  // Patched marker passes, and the full-access policy is never checked.
  writeFileSync(join(root, 'usr', 'bin', 'msys-2.0.dll'), Buffer.from('...DSH namespace marker...'))
  const spec = executor.resolve({})
  assert.equal(spec.sandboxPolicy.privateNamespaceProvider.endsWith('msys2-namespace.mjs'), true)

  // Replacing the DLL mid-session invalidates the cached verification.
  writeFileSync(join(root, 'usr', 'bin', 'msys-2.0.dll'), Buffer.from('stock runtime after pacman'))
  assert.throws(() => executor.resolve({}), /not the DSH-patched MSYS2 runtime/)

  const fullAccess = executorFor('danger-full-access')
  retargetExecutor(fullAccess, { bashPath: join(root, 'usr', 'bin', 'bash.exe'), msys2Root: root, expectedRuntimeSha256: 'deadbeef' })
  assert.doesNotThrow(() => fullAccess.resolve({}))
})

test('the confined child always starts from an empty indexed git config', () => {
  const make = (env) => ({
    config: { pwshPath: { set() {} } },
    argv() { return ['pwsh', '-Command', 'original'] },
    resolve() { return { command: 'echo t', env, sandboxPolicy: { mode: 'workspace-write' } } },
  })
  const previousCount = process.env.GIT_CONFIG_COUNT
  try {
    // Even a complete ambient pair is replaced: the host value cannot be repaired
    // once a downstream sanitizer strips KEY_* names.
    process.env.GIT_CONFIG_COUNT = '1'
    const executor = make({})
    retargetExecutor(executor, { bashPath: join(FAKE_ROOT, 'usr', 'bin', 'bash.exe'), msys2Root: FAKE_ROOT })
    assert.equal(executor.resolve({}).env.GIT_CONFIG_COUNT, '0')
  } finally {
    if (previousCount === undefined) delete process.env.GIT_CONFIG_COUNT
    else process.env.GIT_CONFIG_COUNT = previousCount
  }

  // A caller-supplied pair is replaced too: KEY_* names may be stripped on the
  // way to the child, so only count 0 is guaranteed to stay consistent.
  const callerPair = make({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*' })
  retargetExecutor(callerPair, { bashPath: join(FAKE_ROOT, 'usr', 'bin', 'bash.exe'), msys2Root: FAKE_ROOT })
  assert.equal(callerPair.resolve({}).env.GIT_CONFIG_COUNT, '0')
})
