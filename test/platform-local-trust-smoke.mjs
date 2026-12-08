import assert from 'node:assert/strict'
import { changeLocalTrust, localTrustStatus } from '../dist-electron/local-trust.js'

const [caPath, platform] = process.argv.slice(2)
assert.ok(caPath, 'A temporary CA certificate path is required.')
assert.equal(platform, 'linux', 'This smoke test is for the Linux runner, where the trust flow can be verified without a desktop confirmation UI.')

try {
  const before = await localTrustStatus(caPath, platform)
  assert.equal(before.available, true, before.message)
  assert.equal(before.trusted, false, 'The unique test CA must start untrusted.')

  const added = await changeLocalTrust(caPath, 'install', platform)
  assert.equal(added.available, true, added.message)
  assert.equal(added.trusted, true, 'The native trust store must confirm this exact CA.')

  const confirmed = await localTrustStatus(caPath, platform)
  assert.equal(confirmed.trusted, true, confirmed.message)
} finally {
  // Always attempt exact-fingerprint removal, including partial installs where
  // the add command succeeds but post-install trust verification fails.
  const removed = await changeLocalTrust(caPath, 'remove', platform)
  assert.equal(removed.available, true, removed.message)
  assert.equal(removed.trusted, false, 'The exact temporary CA must be absent after removal.')
}
