import assert from 'node:assert/strict'
import test from 'node:test'

import { capabilitySidFor, contractVersion, describe, provider } from './msys2-namespace.mjs'

test('capability SID keeps the account authority and replaces the RID', () => {
  const sid = capabilitySidFor('S-1-5-21-11-22-33-1001', 4242)
  assert.equal(sid, 'S-1-5-21-11-22-33-4242')
})

test('capability SID avoids a zero RID and the current account RID', () => {
  assert.equal(capabilitySidFor('S-1-5-21-11-22-33-1001', 0), 'S-1-5-21-11-22-33-1')
  assert.equal(capabilitySidFor('S-1-5-21-11-22-33-1001', 1001), 'S-1-5-21-11-22-33-1002')
})

test('capability SID rejects SIDs outside the S-1-5-21 authority', () => {
  assert.throws(() => capabilitySidFor('S-1-5-18', 7), /S-1-5-21/)
  assert.throws(() => capabilitySidFor('S-1-5-32-544', 7), /S-1-5-21/)
})

test('provider export implements the runner contract', () => {
  assert.equal(provider.contractVersion, 1)
  assert.equal(typeof provider.describe, 'function')
  const spec = provider.describe({ userSidText: 'S-1-5-21-11-22-33-1001' })
  assert.match(spec.capabilitySid, /^S-1-5-21-11-22-33-\d+$/)
  assert.ok(spec.sddl.includes(spec.capabilitySid))
  assert.equal(spec.environment.length, 3)
})

test('describe grants the capability SID, labels Low, and passes the handle placeholder', () => {
  const spec = describe({ userSidText: 'S-1-5-21-11-22-33-1001' })
  assert.equal(contractVersion, 1)
  assert.match(spec.capabilitySid, /^S-1-5-21-11-22-33-\d+$/)
  assert.match(spec.sddl, /\(A;OICI;0x0002000F;;;AU\)/)
  assert.ok(spec.sddl.includes(`(A;OICI;0x0002000F;;;${spec.capabilitySid})`))
  assert.ok(spec.sddl.endsWith('S:(ML;OICI;NW;;;LW)'))
  assert.deepEqual(spec.environment, [
    ['DSH_MSYS2_PRIVATE_NAMESPACE', '1'],
    ['DSH_MSYS_NAMESPACE_HANDLE', '{handle}'],
    ['DSH_MSYS_NAMESPACE_SID', spec.capabilitySid],
  ])
})
