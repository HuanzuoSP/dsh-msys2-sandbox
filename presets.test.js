import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { composePreset, PRESET_ID, PRESET_NAME, PRESET_ORDER, SHELL_GROUP_ID } from './preset-data.js'
import { parseShippedPreset, presetRowsOf, readShippedStandardPreset } from './preset-source.js'
import { Config, apply, registerPresets } from './presets.js'

const FIXTURE_YAML = `- insert:
    - id: preset-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: standard
        order: 1
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: hi
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: tool-pwsh
            name: '@deepseek-ai/dsh-tool-pwsh'
            disabled: !!js process.platform !== 'win32'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
`

const EXECUTOR_CONFIG = {
  bashPath: 'C:\\msys64\\usr\\bin\\bash.exe',
  msys2Root: 'C:\\msys64',
  expectedRuntimeSha256: '',
  diagnosticLog: '',
  promptSection: true,
  denialSignatureAdditions: ['os error 5'],
}

function shippedFixture() {
  return {
    path: 'C:\\fake\\presets\\standard.patch.yml',
    rows: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'hi' } },
      { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: { __jsExpr: "process.platform === 'win32'" } },
      { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', disabled: { __jsExpr: "process.platform !== 'win32'" } },
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
    ],
  }
}

function writeFakeWebAppPackage(yaml = FIXTURE_YAML) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bash-ucrt64-webapp-'))
  mkdirSync(join(dir, 'presets'), { recursive: true })
  writeFileSync(join(dir, 'presets', 'standard.patch.yml'), yaml)
  return dir
}

function makeRegistrationContext({ register } = {}) {
  const state = {
    registered: [],
    unregistered: [],
    cleanups: [],
    warnings: [],
    infos: [],
    listeners: new Map(),
  }
  const shippedDir = writeFakeWebAppPackage()
  const registry = {
    ctx: { baseUrl: import.meta.url },
    register: async (definition) => {
      state.registered.push(definition)
      if (register !== undefined) return register(definition)
      return async () => {
        state.unregistered.push(definition.id)
      }
    },
  }
  const ctx = {
    agentPresets: registry,
    logger: {
      warn: (...args) => state.warnings.push(args.join(' ')),
      info: (...args) => state.infos.push(args.join(' ')),
    },
    effect: (callback) => {
      const dispose = callback()
      state.cleanups.push(dispose)
      return dispose
    },
    get: (name) => (name === 'pluginPackages'
      ? { packageOf: () => ({ dir: shippedDir }) }
      : undefined),
    on: (name, handler) => {
      const handlers = state.listeners.get(name) ?? new Set()
      handlers.add(handler)
      state.listeners.set(name, handlers)
      return () => {
        handlers.delete(handler)
      }
    },
  }
  const emit = (name) => {
    for (const handler of state.listeners.get(name) ?? []) handler()
  }
  return { ctx, state, shippedDir, emit }
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('timed out waiting for condition')
}

test('preset YAML keeps !!js nodes unevaluated and extracts standard plugin rows', () => {
  const document = parseShippedPreset(FIXTURE_YAML, 'fixture.yml')
  const rows = presetRowsOf(document, 'fixture.yml')
  assert.equal(rows.length, 4)
  assert.deepEqual(rows[1].disabled, { __jsExpr: "process.platform === 'win32'" })
  assert.equal(rows[0].id, 'persona')
})

test('preset source rejects non-standard, malformed and row-less declarations', () => {
  const notStandard = FIXTURE_YAML.replace('id: standard', 'id: other')
  assert.throws(() => presetRowsOf(parseShippedPreset(notStandard, 'f.yml'), 'f.yml'), /declares the id "other"/)
  assert.throws(() => presetRowsOf(parseShippedPreset('- insert:\n    - id: x\n', 'f.yml'), 'f.yml'), /inserts no @deepseek-ai\/dsh-agent-preset row/)
  assert.throws(() => parseShippedPreset(': [broken', 'f.yml'), /not valid YAML/)
  const noRows = FIXTURE_YAML.replace(/        plugins:[\s\S]*$/, '        plugins: []\n')
  assert.throws(() => presetRowsOf(parseShippedPreset(noRows, 'f.yml'), 'f.yml'), /declares no rows/)
})

test('composePreset replaces tool-bash/tool-pwsh with an isolated realm group', () => {
  const shipped = shippedFixture()
  const definition = composePreset(shipped, EXECUTOR_CONFIG)
  assert.equal(definition.id, PRESET_ID)
  assert.equal(definition.name, PRESET_NAME)
  assert.equal(definition.order, PRESET_ORDER)
  assert.deepEqual(definition.plugins.map((row) => row.id), ['persona', SHELL_GROUP_ID, 'tool-fs'])
  assert.equal(definition.plugins.some((row) => row.id === 'tool-bash' || row.id === 'tool-pwsh'), false)
  const group = definition.plugins[1]
  assert.equal(group.name, 'cordis:group')
  assert.equal(group.group, true)
  assert.deepEqual(group.isolate, { shell: true, terminals: true })
  const children = group.config
  assert.deepEqual(children.map((row) => row.id), [
    'bash-ucrt64',
    'bash-ucrt64-terminal',
    'bash-ucrt64-terminal-pty',
    'tool-bash',
    'bash-ucrt64-persistent',
  ])
  const executor = children[0]
  assert.match(executor.name, /\/index\.js$/)
  assert.deepEqual(executor.config, EXECUTOR_CONFIG)
  const bashTool = children.find((row) => row.id === 'tool-bash')
  assert.equal(Object.hasOwn(bashTool, 'disabled'), false, 'the shipped platform condition is dropped inside the realm')
  const persistent = children.find((row) => row.id === 'bash-ucrt64-persistent')
  assert.equal(persistent.disabled, true)
  const pty = children.find((row) => row.id === 'bash-ucrt64-terminal-pty')
  assert.deepEqual(pty.inject, ['shell'])
  assert.match(pty.config.shellPath.__jsExpr, /enginePath/)
  assert.match(pty.config.shellArgs.__jsExpr, /engineArgs/)
})

test('composePreset refuses a reshaped shipped shell surface', () => {
  const missing = shippedFixture()
  missing.rows = missing.rows.filter((row) => row.id !== 'tool-bash')
  assert.throws(() => composePreset(missing, EXECUTOR_CONFIG), /no longer declares tool-bash/)

  const nested = shippedFixture()
  nested.rows = [
    {
      id: 'shell-group',
      name: 'cordis:group',
      group: true,
      config: [{ id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' }],
    },
  ]
  assert.throws(() => composePreset(nested, EXECUTOR_CONFIG), /inside group shell-group/)

  const duplicate = shippedFixture()
  duplicate.rows.push({ id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' })
  assert.throws(() => composePreset(duplicate, EXECUTOR_CONFIG), /declares tool-bash more than once/)
})

test('readShippedStandardPreset resolves the web-app package and reads standard rows', async () => {
  const shippedDir = writeFakeWebAppPackage()
  const ctx = {
    get: (name) => (name === 'pluginPackages'
      ? { packageOf: () => ({ dir: shippedDir }) }
      : undefined),
  }
  const shipped = await readShippedStandardPreset(ctx, import.meta.url)
  assert.equal(shipped.path, join(shippedDir, 'presets', 'standard.patch.yml'))
  assert.equal(shipped.rows.length, 4)
})

test('registerPresets registers the composed preset and unregisters it on dispose', async () => {
  const { ctx, state } = makeRegistrationContext()
  await registerPresets(ctx, Config({ bashPath: EXECUTOR_CONFIG.bashPath, msys2Root: EXECUTOR_CONFIG.msys2Root }), 'win32')
  assert.equal(state.registered.length, 1)
  assert.equal(state.registered[0].id, 'bash-ucrt64')
  assert.equal(state.registered[0].name, PRESET_NAME)
  assert.equal(state.registered[0].plugins.some((row) => row.id === SHELL_GROUP_ID), true)
  assert.equal(state.infos.length, 1)
  for (const dispose of state.cleanups) dispose()
  assert.deepEqual(state.unregistered, ['bash-ucrt64'])
})

test('registerPresets skips non-Windows platforms with a warning', async () => {
  const { ctx, state } = makeRegistrationContext()
  await registerPresets(ctx, Config({}), 'linux')
  assert.equal(state.registered.length, 0)
  assert.match(state.warnings[0], /Windows-only/)
})

test('registerPresets tolerates an already-registered preset id', async () => {
  const { ctx, state } = makeRegistrationContext({
    register: async () => {
      throw new Error('Duplicate agent preset: bash-ucrt64')
    },
  })
  await assert.doesNotReject(() => registerPresets(ctx, Config({}), 'win32'))
  assert.equal(state.warnings.length, 1)
  assert.match(state.warnings[0], /already registered/)
})

test('apply calls the platform-aware registration entry and Config has defaults', async () => {
  const config = Config({})
  assert.equal(config.bashPath.get().startsWith('C:\\'), true)
  assert.equal(config.msys2Root.get().startsWith('C:\\'), true)
  assert.equal(typeof apply, 'function')
})

test('registerPresets re-registers the preset when volatile path settings change', async () => {
  const { ctx, state, emit } = makeRegistrationContext()
  const live = { bashPath: 'C:\\msys64\\usr\\bin\\bash.exe', msys2Root: 'C:\\msys64' }
  const config = {
    bashPath: { get: () => live.bashPath },
    msys2Root: { get: () => live.msys2Root },
    expectedRuntimeSha256: '',
    diagnosticLog: '',
    promptSection: true,
    denialSignatureAdditions: ['os error 5'],
  }
  await registerPresets(ctx, config, 'win32')
  assert.equal(state.registered.length, 1)

  live.bashPath = 'C:\\alt-msys64\\usr\\bin\\bash.exe'
  live.msys2Root = 'C:\\alt-msys64'
  emit('loader/volatile-update')
  await waitFor(() => state.registered.length === 2)

  const group = state.registered[1].plugins.find((row) => row.id === SHELL_GROUP_ID)
  const executor = group.config.find((row) => row.id === 'bash-ucrt64')
  assert.equal(executor.config.bashPath, live.bashPath)
  assert.equal(executor.config.msys2Root, live.msys2Root)
  assert.deepEqual(state.unregistered, ['bash-ucrt64'])

  for (const dispose of state.cleanups) dispose()
  assert.equal(state.unregistered.length, 2)
})
