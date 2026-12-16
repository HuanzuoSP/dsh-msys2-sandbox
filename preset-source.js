/**
 * Locating, reading and shape-checking the shipped standard preset this
 * bundle's preset follows.
 *
 * The composition is not copied at release time: the shipped
 * `presets/standard.patch.yml` of the installed `@deepseek-ai/dsh-web-app`
 * package is read and carried into the definition, with only its shell surface
 * replaced. This keeps every other row and platform branch in step with the
 * installed harness line.
 * @module dsh-bash-ucrt64/preset-source
 */

import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { parse } from 'yaml'

/** The package that ships the preset bodies this bundle follows. */
export const SHIPPED_PRESET_PACKAGE = '@deepseek-ai/dsh-web-app'

/** The one shipped preset this bundle follows in the first version. */
export const SHIPPED_STANDARD_ID = 'standard'

/** The row name a shipped preset file declares its composition with. */
const PRESET_DECLARATION = '@deepseek-ai/dsh-agent-preset'

/** The shipped YAML dialect's `!!js` tag, left for the Loader to evaluate. */
const JS_EXPRESSION_TAG = {
  tag: 'tag:yaml.org,2002:js',
  resolve: (expression) => ({ __jsExpr: expression }),
}

/** Short diagnostic form of an unknown thrown value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Parse one shipped patch file with the Loader's own dialect.
 * @param text - the file's contents.
 * @param at - the path to name in a diagnostic.
 * @returns the parsed document.
 * @throws when the text is not YAML this dialect accepts.
 */
export function parseShippedPreset(text, at) {
  try {
    return parse(text, { customTags: [JS_EXPRESSION_TAG] })
  } catch (error) {
    throw new Error(`dsh-bash-ucrt64: the shipped preset at ${at} is not valid YAML: ${messageOf(error)}`)
  }
}

/**
 * Extract the plugin rows of the shipped preset declaration.
 * @param document - parsed patch document.
 * @param at - path named in errors.
 * @returns the preset's plugin rows.
 * @throws when the declaration is missing, declares a different id, or has no rows.
 */
export function presetRowsOf(document, at) {
  if (!Array.isArray(document)) {
    throw new Error(`dsh-bash-ucrt64: the shipped preset at ${at} is not a list of patch entries`)
  }
  const inserted = []
  for (const entry of document) {
    if (entry === null || typeof entry !== 'object' || !Array.isArray(entry.insert)) continue
    for (const row of entry.insert) {
      if (row !== null && typeof row === 'object') inserted.push(row)
    }
  }
  if (inserted.length === 0) {
    throw new Error(`dsh-bash-ucrt64: the shipped preset at ${at} inserts no row`)
  }
  const row = inserted.find((candidate) => candidate.name === PRESET_DECLARATION)
  if (row === undefined) {
    throw new Error(`dsh-bash-ucrt64: the shipped preset at ${at} inserts no ${PRESET_DECLARATION} row`)
  }
  const config = row.config
  if (config === null || typeof config !== 'object') {
    throw new Error(`dsh-bash-ucrt64: the ${PRESET_DECLARATION} row at ${at} carries no configuration object`)
  }
  if (config.id !== SHIPPED_STANDARD_ID) {
    throw new Error(
      `dsh-bash-ucrt64: the shipped preset at ${at} declares the id ${JSON.stringify(config.id)}, not ${JSON.stringify(SHIPPED_STANDARD_ID)}`,
    )
  }
  const plugins = config.plugins
  if (!Array.isArray(plugins) || plugins.length === 0) {
    throw new Error(`dsh-bash-ucrt64: the shipped preset at ${at} declares no rows`)
  }
  return plugins
}

/**
 * Read one shipped preset file at a known path.
 * @param path - the file to read.
 * @returns the path and its plugin rows.
 * @throws when the file cannot be read or is not the standard preset.
 */
export async function readStandardPresetFile(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`dsh-bash-ucrt64: cannot read the shipped preset at ${path}: ${messageOf(error)}`)
  }
  return { path, rows: presetRowsOf(parseShippedPreset(text, path), path) }
}

/**
 * Locate and read the shipped standard preset from the installed web-app
 * package.
 * @param ctx - this entry's context, for the launcher-owned package service.
 * @param base - the resolution base of the registry the definition is registered into.
 * @returns the resolved path and its plugin rows.
 * @throws when the package cannot be located or the file is not the standard preset.
 */
export async function readShippedStandardPreset(ctx, base) {
  const dir = resolveShippedPresetDir(ctx, base)
  return readStandardPresetFile(join(dir, 'presets', `${SHIPPED_STANDARD_ID}.patch.yml`))
}

/**
 * Directory of the package carrying the shipped preset files.
 * @param ctx - this entry's context.
 * @param base - the registry's resolution base, or undefined.
 * @returns the package directory.
 * @throws when neither package lookup nor module resolve finds it.
 */
function resolveShippedPresetDir(ctx, base) {
  const parent = base ?? import.meta.url
  const problems = []
  let packages
  try {
    packages = typeof ctx.get === 'function' ? ctx.get('pluginPackages') : undefined
  } catch (error) {
    problems.push(`pluginPackages lookup threw: ${messageOf(error)}`)
  }
  if (packages !== undefined && typeof packages.packageOf === 'function') {
    try {
      const found = packages.packageOf(SHIPPED_PRESET_PACKAGE, parent)
      const dir = found?.dir ?? (found?.manifestPath === undefined ? undefined : dirname(found.manifestPath))
      if (dir !== undefined) return dir
      problems.push(`pluginPackages.packageOf named no directory for ${SHIPPED_PRESET_PACKAGE}`)
    } catch (error) {
      problems.push(`pluginPackages.packageOf threw: ${messageOf(error)}`)
    }
  } else {
    problems.push('pluginPackages is not mounted')
  }
  try {
    return dirname(createRequire(parent).resolve(`${SHIPPED_PRESET_PACKAGE}/package.json`))
  } catch (error) {
    problems.push(`the module resolve could not resolve ${SHIPPED_PRESET_PACKAGE}/package.json: ${messageOf(error)}`)
  }
  throw new Error(
    `dsh-bash-ucrt64: cannot locate ${SHIPPED_PRESET_PACKAGE}, which carries the shipped preset this bundle follows, from ${parent}: ${problems.join('; ')}`,
  )
}
