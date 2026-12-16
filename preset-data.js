/**
 * The preset composition this bundle contributes.
 *
 * The `bash-ucrt64` preset follows the shipped `standard` composition of the
 * installed harness line with one change: its `tool-bash` and `tool-pwsh`
 * shell surface is replaced by an isolated realm group that mounts the
 * MSYS2 bash executor, the harness terminal rows and the shipped `tool-bash`
 * row. Every other row is carried exactly as the installed shipped file
 * declares it.
 * @module dsh-bash-ucrt64/preset-data
 */

/** The preset id this bundle registers. */
export const PRESET_ID = 'bash-ucrt64'

/** Display name of the preset. */
export const PRESET_NAME = 'MSYS2 UCRT64 Bash (Windows)'

/** Display description of the preset. */
export const PRESET_DESCRIPTION =
  'MSYS2 UCRT64 bash on Windows with the harness file sandbox, background jobs, and spill-backed output; an alternative shell preset alongside Native Bash.'

/** Roster position; the native bash presets use 5-7. */
export const PRESET_ORDER = 8

/** The shipped shell rows this preset replaces, by id. */
export const REPLACED_ROWS = ['tool-bash', 'tool-pwsh']

/** The realm group id that replaces the shipped shell rows. */
export const SHELL_GROUP_ID = 'bash-ucrt64-shell'

/** This package's own executor entry, resolved by URL so no harness installation needs to carry it. */
export const SELF_ENTRY = new URL('./index.js', import.meta.url).href

/** The `!!js` expression node shape the Loader recognizes. */
export const jsExpr = (expression) => ({ __jsExpr: expression })

/** The description of the disabled persistent bash row mounted as a switchable extra. */
const PERSISTENT_DESCRIPTION = `Run commands in a persistent bash shell
* State is persistent across command calls and discussions with the user.
* This is a bash (POSIX) shell on Windows, not PowerShell; use bash syntax and POSIX paths.
* Please avoid commands that may produce a very large amount of output.
* Please run long lived commands in the background, e.g. 'sleep 10 &' or start a server in the background.`

/**
 * Build the realm group that replaces the shipped shell rows.
 * @param shippedRows - rows from the shipped standard preset.
 * @param executorConfig - settings handed to the preset's executor row.
 * @returns the realm group row.
 * @throws when the shipped `tool-bash` row is missing.
 */
function shellGroupFor(shippedRows, executorConfig) {
  const shippedBash = shippedRows.find((row) => row.id === 'tool-bash')
  if (shippedBash === undefined) {
    throw new Error('dsh-bash-ucrt64: the shipped standard preset declares no tool-bash row for the realm group to mount')
  }
  // The platform condition on the shipped row decides which shipped shell is
  // enabled; inside this realm the row runs on the MSYS2 bash executor, so the
  // condition is dropped while the rest of the row is carried.
  const { disabled: _disabled, ...bashRow } = shippedBash
  const executorRow = {
    id: PRESET_ID,
    name: SELF_ENTRY,
    config: executorConfig,
  }
  const terminalRow = {
    id: 'bash-ucrt64-terminal',
    name: '@deepseek-ai/dsh-terminal',
  }
  const terminalPtyRow = {
    id: 'bash-ucrt64-terminal-pty',
    name: '@deepseek-ai/dsh-terminal-bash',
    inject: ['shell'],
    config: {
      backendType: 'shell',
      shellDialect: 'bash',
      shellPath: jsExpr("ctx.get('shell')?.enginePath ?? ''"),
      shellArgs: jsExpr("ctx.get('shell')?.engineArgs ?? []"),
      timeoutMs: 300000,
    },
  }
  const persistentRow = {
    id: 'bash-ucrt64-persistent',
    name: '@deepseek-ai/dsh-tool-bash-persistent',
    config: { timeoutMs: 300000, description: PERSISTENT_DESCRIPTION },
    disabled: true,
  }
  return {
    id: SHELL_GROUP_ID,
    name: 'cordis:group',
    group: true,
    isolate: { shell: true, terminals: true },
    config: [executorRow, terminalRow, terminalPtyRow, bashRow, persistentRow],
  }
}

/**
 * Compose the `bash-ucrt64` preset definition from shipped standard rows.
 * @param shipped - the shipped standard preset as read.
 * @param executorConfig - settings handed to the preset's executor row.
 * @returns the definition to register with `ctx.agentPresets.register`.
 * @throws when the shipped shell surface is missing, duplicated, or moved into a group.
 */
export function composePreset(shipped, executorConfig) {
  const rows = shipped.rows
  const replaced = new Set(REPLACED_ROWS)
  const indices = []
  const found = new Set()
  for (const [index, row] of rows.entries()) {
    if (replaced.has(row.id)) {
      if (found.has(row.id)) {
        throw new Error(`dsh-bash-ucrt64: the shipped preset at ${shipped.path} declares ${row.id} more than once`)
      }
      found.add(row.id)
      indices.push(index)
      continue
    }
    const children = Array.isArray(row.config) ? row.config : []
    const nested = children.filter((child) => child !== null && typeof child === 'object' && replaced.has(child.id))
    if (nested.length > 0) {
      throw new Error(
        `dsh-bash-ucrt64: the shipped preset at ${shipped.path} carries ${nested.map((child) => child.id).join(', ')} inside group ${row.id}; the shell surface this bundle replaces has changed`,
      )
    }
  }
  const missing = REPLACED_ROWS.filter((id) => !found.has(id))
  if (missing.length > 0) {
    throw new Error(
      `dsh-bash-ucrt64: the shipped preset at ${shipped.path} no longer declares ${missing.join(', ')} as top-level shell rows; the shell surface this bundle replaces has changed`,
    )
  }
  const group = shellGroupFor(rows, executorConfig)
  const first = indices[0]
  const dropped = new Set(indices)
  const kept = rows.filter((_row, index) => !dropped.has(index))
  return {
    id: PRESET_ID,
    name: PRESET_NAME,
    description: PRESET_DESCRIPTION,
    order: PRESET_ORDER,
    plugins: [...kept.slice(0, first), group, ...kept.slice(first)],
  }
}
