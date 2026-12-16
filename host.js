/**
 * Empty Host half for the bundle's client row.
 *
 * dsh-client-modules only discovers a browser bundle from a Loader row whose
 * specifier is the bare package name. This row exists so `client.js` is
 * scanned and loaded; the executable and preset registration live in
 * `index.js` and `dsh-bash-ucrt64/presets`.
 */
export function apply() {}
