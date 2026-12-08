// Opt-in full-stack image migration acceptance test. Uses a unique temporary
// profile, synthetic DB and the locally cached Ubuntu 24.04 source image only.
import assert from 'node:assert/strict'
import net from 'node:net'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { VhostraStore } from '../dist-electron/store.js'
import { DockerRuntimeController } from '../dist-electron/runtime.js'

const legacyImage = 'vhostra-runtime:build-989cfb3f30e84f10d254fb52'
const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-alma-web-migration-'))
const scope = `vhostra-alma-web-${process.pid}`
const store = new VhostraStore(root)
const runtimeRoot = path.dirname(store.layout.runtime.apache)
let runtime
let recoveryTag
let passed = false
const docker = args => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const compose = args => docker(['compose', '--project-name', scope, '--project-directory', runtimeRoot, '-f', path.join(runtimeRoot, 'compose.yml'), ...args])
const availablePort = () => new Promise((resolve, reject) => {
  const server = net.createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(error => error ? reject(error) : resolve(port)) })
})
const controller = () => new DockerRuntimeController(store.layout, () => store.getState(), undefined, scope, undefined, undefined, async () => true)

try {
  docker(['image', 'inspect', legacyImage]) // Never pull or alter the source image.
  runtime = controller()
  const { settings } = await store.getState()
  const [http, https, phpMyAdmin, mariadb, redis, memcached] = await Promise.all(Array.from({ length: 6 }, availablePort))
  settings.ports = { http, https, phpMyAdmin, mariadb, redis, memcached }
  // Match the cached PHP 8.3 integration image so the test does not fetch or
  // build third-party packages merely to exercise image migration.
  settings.selectedPhpVersion = '8.3'
  await store.saveSettings(settings)
  await runtime.start()
  await runtime.createDatabase({ name: 'migration_probe', charset: 'utf8mb4', username: 'migration_user', password: 'synthetic-migration-test-password' })
  const sql = path.join(root, 'fixture.sql')
  await writeFile(sql, "CREATE TABLE probe (id INT PRIMARY KEY, value VARCHAR(30)); INSERT INTO probe VALUES (1, 'kept');")
  await runtime.importDatabase('migration_probe', sql)
  assert.match(await readFile(path.join(runtimeRoot, 'healthy-state.json'), 'utf8'), /openlitespeed/)

  // Recreate only this test project's runtime using the locally installed
  // Ubuntu image to model an application upgrade from a legacy runtime.
  await compose(['stop', 'runtime'])
  const composeFile = path.join(runtimeRoot, 'compose.yml')
  const original = await readFile(composeFile, 'utf8')
  const currentImage = original.match(/^\s+image:\s*["']?(vhostra-runtime:build-[a-f0-9]{24})["']?\s*$/m)?.[1]
  assert.ok(currentImage, 'test runtime image tag is present')
  await writeFile(composeFile, original.replace(currentImage, legacyImage), { mode: 0o600 })
  await compose(['up', '--detach', '--no-build', '--pull', 'never', '--force-recreate', '--no-deps', 'runtime'])
  const rows = JSON.parse(docker(['image', 'inspect', legacyImage]))
  assert.notEqual(rows[0]?.Config?.Labels?.['com.vhostra.runtime.base'], 'almalinux-10.3')

  const candidatePorts = (async () => {
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      const names = docker(['ps', '--format', '{{.Names}}']).trim().split(/\r?\n/)
      const candidateName = names.find(name => name.startsWith(`${scope}-candidate-`) && name.endsWith('-runtime-1'))
      if (candidateName) {
        const [candidate] = JSON.parse(docker(['inspect', candidateName]))
        return Object.values(candidate.NetworkSettings?.Ports ?? {}).flat().filter(Boolean).map(binding => Number(binding.HostPort))
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error('Candidate runtime was not observable during migration validation.')
  })()
  const promotion = runtime.restart()
  const publishedPorts = await candidatePorts
  assert.ok(publishedPorts.includes(http), 'candidate validates on the configured HTTP host port')
  assert.ok(publishedPorts.includes(phpMyAdmin), 'candidate validates on the configured phpMyAdmin host port')
  assert.ok(publishedPorts.includes(https), 'candidate validates on the configured HTTPS host port')
  await promotion
  assert.equal(runtime.current().state, 'running')
  assert.ok((await runtime.listDatabases()).includes('migration_probe'))
  const dump = path.join(root, 'after.sql')
  await runtime.exportDatabase('migration_probe', dump)
  assert.match(await readFile(dump, 'utf8'), /kept/)
  const activeImage = JSON.parse(docker(['inspect', `${scope}-runtime-1`]))[0]?.Image
  const activeLabels = JSON.parse(docker(['image', 'inspect', activeImage]))[0]?.Config?.Labels
  assert.equal(activeLabels?.['com.vhostra.runtime.base'], 'almalinux-10.3')
  assert.match(docker(['exec', `${scope}-runtime-1`, 'cat', '/etc/os-release']), /AlmaLinux.*10\.3/s)
  const recoveryDirectory = (await readdir(store.layout.backups)).find(name => name.startsWith('runtime-recovery-'))
  assert.ok(recoveryDirectory, 'migration recovery directory is retained')
  const journal = JSON.parse(await readFile(path.join(store.layout.backups, recoveryDirectory, 'recovery.json'), 'utf8'))
  recoveryTag = journal.recoveryTag
  assert.equal(journal.state, 'verified-awaiting-user-removal')
  console.log('Isolated Ubuntu-to-AlmaLinux full-stack runtime migration passed: PHP 8.3, OpenLiteSpeed, synthetic MariaDB data, service health and retained recovery image verified.')
  passed = true
} catch (error) {
  try { console.error(docker(['logs', '--tail', '100', `${scope}-runtime-1`])) } catch {}
  throw error
} finally {
  if (runtime) {
    runtime.dispose()
    try { await runtime.resetRuntime(false); await runtime.pauseBackgroundWork() } catch {}
  }
  if (recoveryTag) try { docker(['image', 'rm', recoveryTag]) } catch {}
  await rm(root, { recursive: true, force: true })
  if (!passed) console.error('The isolated test profile and containers were cleaned; the existing live Vhostra project was not addressed.')
}
