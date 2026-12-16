/**
 * Host-plane registration entry: contributes the `bash-ucrt64` agent preset to
 * the DSH agent-preset registry.
 *
 * The executor and tool rows belong inside the preset's isolated realm; this
 * entry stays on the plane that declares presets, injects `agentPresets`, reads
 * the shipped `standard` preset of the running harness installation and
 * registers the composed `bash-ucrt64` definition.
 * @module dsh-bash-ucrt64/presets
 */

import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_BASH_PATH, DEFAULT_MSYS2_ROOT } from './index.js'
import { composePreset, PRESET_ID } from './preset-data.js'
import { readShippedStandardPreset } from './preset-source.js'

/** Plugin name, as the Loader tree and its diagnostics show it. */
export const name = 'bash-ucrt64-presets'

/** The registry service this entry registers with. */
export const inject = ['agentPresets']

/** Validated settings of the preset registration row. */
export const Config = Schema.object({
  // Volatile fields are exposed by the DSH settings service and can be edited
  // from the settings UI without remounting the registration row.
  bashPath: Schema.string().default(DEFAULT_BASH_PATH).volatile(),
  msys2Root: Schema.string().default(DEFAULT_MSYS2_ROOT).volatile(),
  expectedRuntimeSha256: Schema.string().default(''),
  diagnosticLog: Schema.string().default(''),
  promptSection: Schema.boolean().default(true),
  denialSignatureAdditions: Schema.array(Schema.string()).default(['os error 5']),
})

/** Read a potentially volatile config field, accepting plain test values too. */
function readConfigValue(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    const resolved = value.get()
    return resolved === undefined ? fallback : resolved
  }
  return value === undefined || value === null ? fallback : value
}

/** Build the concrete executor-row configuration from the live registration config. */
function readExecutorConfig(config) {
  const cfg = config ?? {}
  return {
    bashPath: readConfigValue(cfg.bashPath, DEFAULT_BASH_PATH),
    msys2Root: readConfigValue(cfg.msys2Root, DEFAULT_MSYS2_ROOT),
    expectedRuntimeSha256: cfg.expectedRuntimeSha256 ?? '',
    diagnosticLog: cfg.diagnosticLog ?? '',
    promptSection: cfg.promptSection ?? true,
    denialSignatureAdditions: cfg.denialSignatureAdditions ?? ['os error 5'],
  }
}

/** Short description of a thrown value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Register the bundle's preset for the running platform.
 * @param ctx - the entry's context; `agentPresets` is present by `inject`.
 * @param config - validated registration-row settings.
 * @throws when the shipped preset cannot be read or the registry rejects the definition.
 */
export async function apply(ctx, config) {
  return registerPresets(ctx, config, process.platform)
}

/**
 * Register the bundle's preset for one platform.
 * @param ctx - the entry's context; `agentPresets` is present by `inject`.
 * @param config - validated registration-row settings.
 * @param platform - the platform to answer for, normally `process.platform`.
 * @throws when the shipped preset cannot be read or the registry rejects the definition.
 */
export async function registerPresets(ctx, config, platform) {
  if (platform !== 'win32') {
    ctx.logger?.warn?.('dsh-bash-ucrt64: not registering the agent preset: MSYS2 UCRT64 bash is Windows-only')
    return
  }
  const registry = ctx.agentPresets
  let disposed = false
  let currentUnregister
  let currentConfig
  let refreshQueue = Promise.resolve()

  ctx.effect(
    () => () => {
      disposed = true
      const unregister = currentUnregister
      currentUnregister = undefined
      if (unregister !== undefined) void unregister()
    },
    'dsh-bash-ucrt64: agent preset registrations',
  )
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (child) => {
      child.effect(
        () => child.settings.configure({ auto: false }, ctx.fiber),
        'dsh-bash-ucrt64: settings presentation',
      )
    })
  }

  const shipped = await readShippedStandardPreset(ctx, registry.ctx?.baseUrl)
  const mount = async (executorConfig, initial) => {
    const definition = composePreset(shipped, executorConfig)
    let unregister
    try {
      unregister = await registry.register(definition)
    } catch (error) {
      if (error instanceof Error && error.message === `Duplicate agent preset: ${PRESET_ID}`) {
        ctx.logger?.warn?.(
          `dsh-bash-ucrt64: preset '${PRESET_ID}' is already registered in this process — an older copy of this plugin is still mounted, so this app keeps that copy's composition until it restarts`,
        )
        return false
      }
      throw error
    }
    if (disposed) {
      await unregister()
      return false
    }
    currentUnregister = unregister
    ctx.logger?.info?.(
      `dsh-bash-ucrt64: preset '${PRESET_ID}' ${initial ? 'registered' : 'updated'} (${definition.plugins.length} rows; shipped standard at ${shipped.path})`,
    )
    return true
  }

  currentConfig = readExecutorConfig(config)
  if (!(await mount(currentConfig, true))) return

  if (typeof ctx.on === 'function') {
    const refresh = () => {
      refreshQueue = refreshQueue.then(async () => {
        if (disposed) return
        const next = readExecutorConfig(config)
        if (JSON.stringify(next) === JSON.stringify(currentConfig)) return
        const previous = currentConfig
        const previousUnregister = currentUnregister
        currentUnregister = undefined
        if (previousUnregister !== undefined) await previousUnregister()
        if (disposed) return
        try {
          if (await mount(next, false)) {
            currentConfig = next
            return
          }
        } catch (error) {
          ctx.logger?.warn?.(`dsh-bash-ucrt64: failed to apply updated preset configuration: ${messageOf(error)}`)
        }
        // Restore the previous definition if the updated one could not mount.
        try {
          if (await mount(previous, false)) currentConfig = previous
        } catch (error) {
          ctx.logger?.warn?.(`dsh-bash-ucrt64: failed to restore the preset after a config update: ${messageOf(error)}`)
        }
      }).catch((error) => {
        ctx.logger?.warn?.(`dsh-bash-ucrt64: failed to apply updated preset configuration: ${messageOf(error)}`)
      })
    }
    ctx.effect(
      () => ctx.on('loader/volatile-update', refresh),
      'dsh-bash-ucrt64: volatile config updates',
    )
    // Catch a change that landed while the shipped preset was being read.
    refresh()
  }
}
