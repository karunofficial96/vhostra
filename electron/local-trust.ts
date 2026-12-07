import { X509Certificate } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'

const exec = promisify(execFile)
const label = 'Vhostra Local Development CA'

export interface LocalTrustStatus {
  available: boolean
  trusted: boolean
  fingerprint?: string
  expiresAt?: string
  certificateExpiresAt?: string
  certificateValid?: boolean
  store: string
  message: string
}

async function readCa(file: string) {
  const certificate = new X509Certificate(await fs.readFile(file))
  if (!certificate.ca || !certificate.subject.includes('CN=Vhostra Local Development CA')) throw new Error('The local certificate authority file is not a Vhostra CA.')
  return certificate
}

async function command(file: string, args: string[]) {
  try {
    const result = await exec(file, args, { timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true })
    return `${result.stdout}\n${result.stderr}`
  } catch (error) {
    const result = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
    if (typeof result.code === 'number') return `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    throw error
  }
}

async function strictCommand(file: string, args: string[]) {
  try { return await exec(file, args, { timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true }) }
  catch (error) {
    const result = error as NodeJS.ErrnoException & { code?: number }
    if (typeof result.code === 'number') throw new Error(`Native certificate trust command failed (exit code ${result.code}).`)
    throw error
  }
}

function windowsTrustCommand(action: 'install' | 'remove', caPath: string, fingerprint: string) {
  // Use the current-user certificate API directly. certutil -addstore can wait
  // for an interactive confirmation on headless/non-interactive processes.
  // PowerShell's encoded command keeps file paths out of nested shell quoting.
  const pathLiteral = `'${caPath.replaceAll("'", "''")}'`
  const command = action === 'install'
    ? `$ErrorActionPreference='Stop'; $match=[regex]::Match([System.IO.File]::ReadAllText(${pathLiteral}), '-----BEGIN CERTIFICATE-----\\s*(?<body>[A-Za-z0-9+/=\\s]+)-----END CERTIFICATE-----'); if (!$match.Success) { throw 'Vhostra CA certificate PEM is invalid.' }; $certificate=[System.Security.Cryptography.X509Certificates.X509Certificate2]::new([Convert]::FromBase64String(($match.Groups['body'].Value -replace '\\s',''))); if ($certificate.Thumbprint -ne '${fingerprint}') { throw 'Vhostra CA fingerprint changed before trust installation.' }; $store=[System.Security.Cryptography.X509Certificates.X509Store]::new([System.Security.Cryptography.X509Certificates.StoreName]::Root,[System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser); $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite); try { $store.Add($certificate) } finally { $store.Close() }`
    : `$ErrorActionPreference='Stop'; $store=[System.Security.Cryptography.X509Certificates.X509Store]::new('Root','CurrentUser'); $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite); try { foreach ($certificate in @($store.Certificates | Where-Object { $_.Thumbprint -eq '${fingerprint}' })) { $store.Remove($certificate) } } finally { $store.Close() }`
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')]
}

function commandOutputHasFingerprint(output: string, fingerprint: string) {
  return output.split(/\r?\n/).some(line => {
    const hash = line.match(/(?:SHA-1 hash|Cert Hash\(sha1\))\s*:\s*(.*)$/i)?.[1]
    return !!hash && hash.replace(/[^a-f0-9]/gi, '').toUpperCase() === fingerprint
  })
}

function containsFingerprint(pemBundle: string, fingerprint: string) {
  const certificates = pemBundle.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []
  return certificates.some(pem => {
    try { return new X509Certificate(pem).fingerprint.replaceAll(':', '').toUpperCase() === fingerprint }
    catch { return false }
  })
}

async function linuxTrustState(fingerprint: string) {
  const DebianBundles = ['/etc/ssl/certs/ca-certificates.crt']
  let bundleAvailable = false
  for (const bundle of DebianBundles) {
    try {
      const contents = await fs.readFile(bundle, 'utf8')
      bundleAvailable = true
      if (containsFingerprint(contents, fingerprint)) return { available: true, trusted: true }
    } catch { /* This distribution may not use the Debian CA bundle. */ }
  }

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vhostra-trust-check-'))
  try {
    const bundle = path.join(directory, 'ca-anchors.pem')
    await exec('trust', ['extract', '--filter=ca-anchors', '--format=pem-bundle', bundle], { timeout: 15000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
    const contents = await fs.readFile(bundle, 'utf8')
    return { available: true, trusted: containsFingerprint(contents, fingerprint) }
  } catch {
    if (bundleAvailable) return { available: true, trusted: false }
    throw new Error('The p11-kit or system certificate trust bundle is unavailable.')
  } finally { await fs.rm(directory, { recursive: true, force: true }) }
}

async function linuxUpdateCaCertificatesPath() {
  for (const file of ['/usr/sbin/update-ca-certificates', '/usr/bin/update-ca-certificates']) {
    try { await fs.access(file); return file }
    catch { /* Try the other standard Debian-family location. */ }
  }
  return undefined
}

export async function localTrustStatus(caPath: string, platform = process.platform, serverPath?: string): Promise<LocalTrustStatus> {
  let ca: X509Certificate
  try { ca = await readCa(caPath) }
  catch { return { available: false, trusted: false, store: platform, message: 'The local Vhostra certificate authority is not available. Start the runtime with a Site using HTTPS.' } }
  const fingerprint = ca.fingerprint.replaceAll(':', '').toUpperCase()
  let certificateExpiresAt: string | undefined
  let certificateValid: boolean | undefined
  try {
    const server = new X509Certificate(await fs.readFile(serverPath!))
    certificateExpiresAt = server.validTo
    certificateValid = server.ca === false && server.checkHost('localhost') !== undefined &&
      new Date(server.validFrom).getTime() <= Date.now() && new Date(server.validTo).getTime() > Date.now() &&
      new Date(ca.validTo).getTime() > Date.now() && server.issuer === ca.subject && server.verify(ca.publicKey)
  } catch { /* TLS leaf may not exist until the runtime first starts with HTTPS enabled. */ }
  try {
    let output = ''
    let trusted = false
    if (platform === 'darwin') output = await command('/usr/bin/security', ['find-certificate', '-a', '-Z', path.join(os.homedir(), 'Library/Keychains/login.keychain-db')])
    else if (platform === 'win32') output = await command('certutil.exe', ['-user', '-store', 'Root', ca.fingerprint])
    else if (platform === 'linux') {
      const state = await linuxTrustState(fingerprint)
      trusted = state.trusted
      if (!state.available) throw new Error('The Linux trust store is unavailable.')
    }
    else return { available: false, trusted: false, fingerprint, expiresAt: ca.validTo, certificateExpiresAt, certificateValid, store: platform, message: 'Certificate trust is not supported on this operating system.' }
    if (platform !== 'linux') trusted = commandOutputHasFingerprint(output, fingerprint)
    return { available: true, trusted, fingerprint, expiresAt: ca.validTo, certificateExpiresAt, certificateValid, store: platform === 'darwin' ? 'Current user login keychain' : platform === 'win32' ? 'Current user Trusted Root Certification Authorities' : 'Operating system trust store', message: trusted ? 'Vhostra local CA is trusted on this device.' : 'Vhostra local CA is not trusted on this device.' }
  } catch {
    return { available: false, trusted: false, fingerprint, expiresAt: ca.validTo, store: platform, message: platform === 'linux' ? 'The p11-kit trust utility is unavailable; this Linux device trust store could not be checked.' : 'The native device trust store could not be checked.' }
  }
}

export async function changeLocalTrust(caPath: string, action: 'install' | 'remove', platform = process.platform) {
  const ca = await readCa(caPath)
  if (action === 'install' && new Date(ca.validTo).getTime() <= Date.now()) throw new Error('The Vhostra certificate authority has expired. Rotate it with explicit user consent before installing device trust.')
  const thumbprint = ca.fingerprint.replaceAll(':', '').toUpperCase()
  const before = await localTrustStatus(caPath, platform)
  if (!before.available) throw new Error(before.message)
  if (before.trusted === (action === 'install') && !(platform === 'linux' && action === 'remove')) return before
  if (platform === 'darwin') {
    const keychain = path.join(os.homedir(), 'Library/Keychains/login.keychain-db')
    if (action === 'install') await strictCommand('/usr/bin/security', ['add-trusted-cert', '-r', 'trustRoot', '-k', keychain, caPath])
    else await strictCommand('/usr/bin/security', ['delete-certificate', '-Z', thumbprint, keychain])
  } else if (platform === 'win32') {
    await strictCommand('powershell.exe', windowsTrustCommand(action, caPath, thumbprint))
  } else if (platform === 'linux') {
    // pkexec obtains authorization through the desktop's configured polkit
    // agent. The certificate path and action are fixed arguments; no shell runs.
    const updateCaCertificates = await linuxUpdateCaCertificatesPath()
    if (updateCaCertificates) {
      const target = `/usr/local/share/ca-certificates/vhostra-${thumbprint.toLowerCase()}.crt`
      if (action === 'install') {
        await strictCommand('pkexec', ['/usr/bin/install', '-d', '-m', '0755', '/usr/local/share/ca-certificates'])
        await strictCommand('pkexec', ['/usr/bin/install', '-m', '0644', caPath, target])
      } else await strictCommand('pkexec', ['/usr/bin/rm', '-f', target])
      try { await strictCommand('pkexec', [updateCaCertificates]) }
      catch (error) {
        if (action === 'install') {
          await strictCommand('pkexec', ['/usr/bin/rm', '-f', target]).catch(() => undefined)
          await strictCommand('pkexec', [updateCaCertificates]).catch(() => undefined)
        }
        throw error
      }
    } else {
      await strictCommand('pkexec', ['trust', 'anchor', ...(action === 'remove' ? ['--remove'] : ['--store']), caPath])
    }
  } else throw new Error('Vhostra certificate trust changes are not supported on this operating system.')
  const status = await localTrustStatus(caPath, platform)
  if (!status.available || status.trusted !== (action === 'install')) throw new Error(`The native trust store did not confirm the requested change. ${status.message}`)
  return status
}
