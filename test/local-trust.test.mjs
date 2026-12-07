import test from 'node:test'
import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

test('Linux trust status compares parsed anchor certificates instead of trust-list display text', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-linux-trust-status-'))
  const ca = path.join(root, 'ca.pem')
  const bundle = path.join(root, 'anchors.pem')
  const trust = path.join(root, 'trust')
  const priorPath = process.env.PATH
  const priorBundle = process.env.VHOSTRA_TEST_TRUST_BUNDLE
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '2', '-subj', '/CN=Vhostra Local Development CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', path.join(root, 'ca.key'), '-out', ca], { stdio: 'ignore' })
    await writeFile(bundle, await readFile(ca))
    await writeFile(trust, '#!/bin/sh\n[ "$1" = extract ] || exit 2\nfor output do :; done\ncp "$VHOSTRA_TEST_TRUST_BUNDLE" "$output"\n')
    await chmod(trust, 0o700)
    process.env.PATH = `${root}${path.delimiter}${priorPath ?? ''}`
    process.env.VHOSTRA_TEST_TRUST_BUNDLE = bundle

    const trusted = await localTrustStatus(ca, 'linux')
    assert.equal(trusted.available, true, trusted.message)
    assert.equal(trusted.trusted, true)

    const other = path.join(root, 'other.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '2', '-subj', '/CN=Vhostra Local Development CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', path.join(root, 'other.key'), '-out', other], { stdio: 'ignore' })
    const untrusted = await localTrustStatus(other, 'linux')
    assert.equal(untrusted.available, true, untrusted.message)
    assert.equal(untrusted.trusted, false)
  } finally {
    if (priorPath === undefined) delete process.env.PATH
    else process.env.PATH = priorPath
    if (priorBundle === undefined) delete process.env.VHOSTRA_TEST_TRUST_BUNDLE
    else process.env.VHOSTRA_TEST_TRUST_BUNDLE = priorBundle
    await rm(root, { recursive: true, force: true })
  }
})

test('Windows trust status matches CertUtil SHA-1 fingerprints with platform whitespace', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-windows-trust-status-'))
  const ca = path.join(root, 'ca.pem')
  const certutil = path.join(root, 'certutil.exe')
  const priorPath = process.env.PATH
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '2', '-subj', '/CN=Vhostra Local Development CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', path.join(root, 'ca.key'), '-out', ca], { stdio: 'ignore' })
    const fingerprint = new X509Certificate(await readFile(ca)).fingerprint.replaceAll(':', '').toUpperCase()
    const spacedFingerprint = fingerprint.match(/.{2}/g).join(' ')
    await writeFile(certutil, `#!/bin/sh\nprintf 'Cert Hash(sha1): ${spacedFingerprint}\\n'\n`)
    await chmod(certutil, 0o700)
    process.env.PATH = `${root}${path.delimiter}${priorPath ?? ''}`

    const trusted = await localTrustStatus(ca, 'win32')
    assert.equal(trusted.available, true, trusted.message)
    assert.equal(trusted.trusted, true)

    const other = path.join(root, 'other.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '2', '-subj', '/CN=Vhostra Local Development CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', path.join(root, 'other.key'), '-out', other], { stdio: 'ignore' })
    const untrusted = await localTrustStatus(other, 'win32')
    assert.equal(untrusted.available, true, untrusted.message)
    assert.equal(untrusted.trusted, false)
  } finally {
    if (priorPath === undefined) delete process.env.PATH
    else process.env.PATH = priorPath
    await rm(root, { recursive: true, force: true })
  }
})

test('certificate status validates the leaf SAN, validity period, issuer and CA signature', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-local-trust-chain-'))
  const ca = path.join(root, 'ca.pem'), key = path.join(root, 'ca.key')
  const leafKey = path.join(root, 'leaf.key'), csr = path.join(root, 'leaf.csr'), leaf = path.join(root, 'leaf.pem')
  const ext = path.join(root, 'leaf.ext')
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365', '-subj', '/CN=Vhostra Local Development CA', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', key, '-out', ca], { stdio: 'ignore' })
    execFileSync('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', leafKey, '-out', csr], { stdio: 'ignore' })
    await writeFile(ext, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n')
    execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', ca, '-CAkey', key, '-CAcreateserial', '-days', '90', '-sha256', '-extfile', ext, '-out', leaf], { stdio: 'ignore' })
    const valid = await localTrustStatus(ca, 'unsupported', leaf)
    assert.equal(valid.certificateValid, true)
    await execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365', '-subj', '/CN=Vhostra Local Development CA', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-keyout', path.join(root, 'other.key'), '-out', path.join(root, 'other.pem')], { stdio: 'ignore' })
    const mismatched = await localTrustStatus(path.join(root, 'other.pem'), 'unsupported', leaf)
    assert.equal(mismatched.certificateValid, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})
