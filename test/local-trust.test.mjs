import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { changeLocalTrust, localTrustStatus } from '../dist-electron/local-trust.js'

test('local certificate trust inspection rejects non-Vhostra certificates and does not write device stores', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-local-trust-'))
  const ca = path.join(root, 'ca.pem')
  try {
    await writeFile(ca, 'not a certificate')
    const status = await localTrustStatus(ca, 'unsupported')
    assert.equal(status.available, false)
    assert.equal(status.trusted, false)
    await assert.rejects(changeLocalTrust(ca, 'install', 'unsupported'), /certificate|PEM|start line/i)
    assert.equal(await readFile(ca, 'utf8'), 'not a certificate')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('local certificate trust refuses a leaf certificate even with the Vhostra CA name', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-local-trust-leaf-'))
  const leaf = path.join(root, 'leaf.pem')
  try {
    execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1', '-subj', '/CN=Vhostra Local Development CA', '-addext', 'basicConstraints=critical,CA:FALSE', '-keyout', path.join(root, 'key.pem'), '-out', leaf], { stdio: 'ignore' })
    const status = await localTrustStatus(leaf, 'unsupported')
    assert.equal(status.available, false)
    assert.match(status.message, /certificate authority is not available/)
    await assert.rejects(changeLocalTrust(leaf, 'install', 'unsupported'), /not a Vhostra CA/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
