/**
 * The MSYS2 UCRT64 bash environment contract this preset contributes to the
 * system prompt.
 * @module dsh-bash-ucrt64/prompt
 */

/** Prompt-section name; unique so a scoped contribution shadows rather than duplicates. */
export const ENVIRONMENT_SECTION = 'bash-ucrt64:environment'

/**
 * Render the environment contract.
 * @returns the model-facing section text, one sentence per line.
 */
export function describeShellEnvironment() {
  return [
    "This session's `bash` tool runs MSYS2 UCRT64 bash on Windows; use bash syntax.",
    'Inside MSYS2 tools, POSIX paths such as `/d/...` work; `/tmp` is the MSYS2 root tmp directory (`<msys2Root>\\tmp`), not the DSH session temp directory.',
    'DSH host tools (`read`, `grep`, `glob`, `edit`) accept Windows native paths (`D:\\...`) or workspace-relative paths only; pass native paths across that boundary.',
  ].join('\n')
}
