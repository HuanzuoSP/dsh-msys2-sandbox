/**
 * MSYS2 private-object-namespace provider for the DSH Windows ACL sandbox.
 *
 * The sandbox runner loads this module when the shell policy names it, calls
 * `describe()` once per confined process tree, and materializes the namespace
 * itself (the provider owns no native resources). The capability SID is
 * random per execution and is both granted on the namespace root and added to
 * the token's restricting list; the MSYS2 runtime patch reads it from
 * `DSH_MSYS_NAMESPACE_SID` and mirrors it into the DACLs of the objects it
 * creates (sigwait pipes, cygpid sections, anonymous pipes).
 *
 * `DSH_MSYS_NAMESPACE_HANDLE` carries the placeholder `{handle}`: the runner
 * expands it to the inheritable namespace handle, which only exists after the
 * namespace is created.
 * @module dsh-bash-ucrt64/msys2-namespace
 */

import { randomBytes } from 'node:crypto'

/** Contract version understood by @deepseek-ai/dsh-sandbox-windows-acl. */
export const contractVersion = 1

/** SDDL grants Authenticated Users and the capability SID, and labels the namespace Low. */
const NAMESPACE_SDDL = 'D:(A;OICI;0x0002000F;;;AU)(A;OICI;0x0002000F;;;{sid})S:(ML;OICI;NW;;;LW)'

/**
 * Derive a capability SID by replacing the account RID inside the user SID's
 * own NT authority, so the SID stays valid without inventing an authority.
 * @param userSidText - the token user SID, e.g. `S-1-5-21-1-2-3-1001`.
 * @param randomValue - entropy used for the replacement RID.
 * @returns the capability SID text.
 */
export function capabilitySidFor(userSidText, randomValue) {
  const authorities = String(userSidText).split('-')
  if (authorities[0] !== 'S' || authorities[1] !== '1' || authorities[2] !== '5' || authorities[3] !== '21' || authorities.length < 8) {
    throw new Error(`MSYS2 private namespace requires an S-1-5-21-… user SID, received ${userSidText}`)
  }
  const currentRid = Number(authorities[authorities.length - 1])
  const candidate = randomValue >>> 0
  const rid = candidate === 0 || candidate === currentRid ? (candidate + 1) >>> 0 || 1 : candidate
  return [...authorities.slice(0, -1), String(rid)].join('-')
}

/** The provider object the sandbox runner imports (see the named exports for tests). */
export const provider = { contractVersion, describe }

/**
 * Describe the private namespace for one confined process tree.
 * @param input - `userSidText` from the sandbox runner's token.
 * @returns capability SID, namespace SDDL, and the child environment.
 */
export function describe({ userSidText }) {
  const capabilitySid = capabilitySidFor(userSidText, randomBytes(4).readUInt32LE(0))
  return {
    capabilitySid,
    sddl: NAMESPACE_SDDL.replace('{sid}', capabilitySid),
    environment: [
      ['DSH_MSYS2_PRIVATE_NAMESPACE', '1'],
      ['DSH_MSYS_NAMESPACE_HANDLE', '{handle}'],
      ['DSH_MSYS_NAMESPACE_SID', capabilitySid],
    ],
  }
}
