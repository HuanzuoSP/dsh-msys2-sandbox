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
  bashPath: Schema.string().default(DEFAULT_BASH_PATH),
  msys2Root: Schema.string().default(DEFAULT_MSYS2_ROOT),
  expectedRuntimeSha256: Schema.string().default(''),
  diagnosticLog: Schema.string().default(''),
  promptSection: Schema.boolean().default(true),
  denialSignatureAdditions: Schema.array(Schema.string()).default(['os error 5']),
})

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
  const cfg = config ?? {}
  const registry = ctx.agentPresets
  const registered = []
  let disposed = false
  ctx.effect(
    () => () => {
      disposed = true
      for (const unregister of registered) void unregister()
    },
    'dsh-bash-ucrt64: agent preset registrations',
  )

  const shipped = await readShippedStandardPreset(ctx, registry.ctx?.baseUrl)
  const executorConfig = {
    bashPath: cfg.bashPath ?? DEFAULT_BASH_PATH,
    msys2Root: cfg.msys2Root ?? DEFAULT_MSYS2_ROOT,
    expectedRuntimeSha256: cfg.expectedRuntimeSha256 ?? '',
    diagnosticLog: cfg.diagnosticLog ?? '',
    promptSection: cfg.promptSection ?? true,
    denialSignatureAdditions: cfg.denialSignatureAdditions ?? ['os error 5'],
  }
  const definition = composePreset(shipped, executorConfig)
  let unregister
  try {
    unregister = await registry.register(definition)
  } catch (error) {
    if (error instanceof Error && error.message === `Duplicate agent preset: ${PRESET_ID}`) {
      ctx.logger?.warn?.(
        `dsh-bash-ucrt64: preset '${PRESET_ID}' is already registered in this process — an older copy of this plugin is still mounted, so this app keeps that copy's composition until it restarts`,
      )
      return
    }
    throw error
  }
  if (disposed) {
    await unregister()
    return
  }
  registered.push(unregister)
  ctx.logger?.info?.(
    `dsh-bash-ucrt64: preset '${PRESET_ID}' registered (${definition.plugins.length} rows; shipped standard at ${shipped.path})`,
  )
}
