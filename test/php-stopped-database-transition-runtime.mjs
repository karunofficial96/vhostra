// Focused Docker-backed PHP transition, stopped-database gate, and rollback
// acceptance. All Sites, MariaDB data, Compose projects, and runtime state are
// synthetic and confined to a unique temporary profile.
import assert from 'node:assert/strict'
import { mkdtemp, realpath, mkdir, writeFile, rm, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { VhostraStore } from '../dist-electron/store.js'
import { DockerRuntimeController } from '../dist-electron/runtime.js'

const temporary = await mkdtemp(path.join(os.tmpdir(), 'vhostra-php-db-transition-'))
const root = await realpath(temporary)
const scope = `vhostra-php-db-transition-${process.pid}`
const databaseScope = `${scope}-database`
const store = new VhostraStore(root, path.resolve('dist-welcome'))
const runtime = new DockerRuntimeController(store.layout, () => store.getState(), undefined, scope)
const docker = args => execFileSync('docker', args, { encoding: 'utf8', timeout: 120000 }).trim()
const inventory = () => ({
  containers: docker(['ps', '-a', '--filter', `label=com.docker.compose.project=${scope}`, '--format', '{{.ID}}']).split('\n').filter(Boolean).sort(),
  databaseContainers: docker(['ps', '-a', '--filter', `label=com.docker.compose.project=${databaseScope}`, '--format', '{{.ID}}']).split('\n').filter(Boolean).sort(),
  networks: docker(['network', 'ls', '--filter', `label=com.docker.compose.project=${scope}`, '--format', '{{.ID}}']).split('\n').filter(Boolean).sort(),
  databaseNetworks: docker(['network', 'ls', '--filter', `label=com.docker.compose.project=${databaseScope}`, '--format', '{{.ID}}']).split('\n').filter(Boolean).sort(),
})
const before = inventory()
const imagesBefore = new Set(docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']).split('\n').filter(Boolean))
const ports = { http: 34780, https: 34743, phpMyAdmin: 34781, mariadb: 34706, redis: 34779, memcached: 34711 }
const db = sql => runtime.databaseCompose(['exec', '-T', 'mariadb', 'mariadb', '-uroot', '-N', '-e', sql])
let finished = false

async function applySettings(next) {
  const previous = await store.getState()
  await store.saveSettings(next)
  try { await runtime.applyConfiguration() }
  catch (error) { await store.saveSettings(previous.settings); throw error }
}

async function assertPhpVersion(siteId, version) {
  const web = await fetch(`http://127.0.0.1:${ports.http}/vhostra-health.php`, { headers: { Host: 'localhost' } })
  assert.equal(web.status, 200)
  assert.match(await web.text(), new RegExp(`^vhostra-lsphp:${version.replace('.', '\\.')}\\.`), `served OpenLiteSpeed PHP ${version}`)
  const cli = await runtime.runSiteCommand(siteId, 'php -r \'echo PHP_VERSION;\'')
  assert.equal(cli.exitCode, 0, cli.stderr)
  assert.match(cli.stdout, new RegExp(`^${version.replace('.', '\\.')}\\.`), `fresh Site CLI PHP ${version}`)
  const xml = await runtime.runSiteCommand(siteId, 'php -r \'echo json_encode([extension_loaded("dom"),extension_loaded("xml"),extension_loaded("xmlwriter")]);\'')
  assert.equal(xml.exitCode, 0, xml.stderr)
  assert.deepEqual(JSON.parse(xml.stdout), [true, true, true], 'saved XML selection is present in a fresh Site CLI container')
}

try {
  const initial = await store.getState()
  await store.saveSettings({
    ...initial.settings,
    selectedPhpVersion: '8.1',
    selectedWebServer: 'openlitespeed',
    php: { ...initial.settings.php, extensions: ['xml'], disabledExtensions: [] },
    ports,
  })
  const siteRoot = path.join(root, 'synthetic-site')
  await mkdir(siteRoot, { recursive: true })
  await writeFile(path.join(siteRoot, 'artisan'), '<?php echo "synthetic artisan";')
  const siteState = await store.addSite({ name: 'Transition fixture', documentRoot: siteRoot, url: 'http://transition.test' })
  const siteId = siteState.sites.find(site => site.documentRoot === siteRoot).id

  await runtime.start()
  await db('CREATE DATABASE transition_fixture; CREATE TABLE transition_fixture.identity (id INT PRIMARY KEY); INSERT INTO transition_fixture.identity VALUES (817);')
  await assertPhpVersion(siteId, '8.1')

  const first = await store.getState()
  await applySettings({ ...first.settings, selectedPhpVersion: '8.2' })
  await assertPhpVersion(siteId, '8.2')
  assert.equal(await db('SELECT id FROM transition_fixture.identity'), '817\n', 'healthy PHP switch preserves MariaDB data')
  console.log('PASS PHP 8.1 → 8.2 with healthy MariaDB; web PHP, fresh Site CLI XML modules, and synthetic data were verified.')

  await runtime.controlManagedService('mariadb', 'stop')
  assert.equal(await runtime.databaseStatus(), 'stopped')
  const stoppedContainer = docker(['inspect', `${scope}-mariadb`, '--format', '{{.State.StartedAt}} {{.State.FinishedAt}}'])
  const stoppedState = await store.getState()
  const backupEntriesBefore = await readdir(store.layout.backups)
  const projectBefore = inventory()
  await assert.rejects(
    applySettings({ ...stoppedState.settings, selectedPhpVersion: '8.1' }),
    /MariaDB is stopped.*consistent database snapshot.*Start MariaDB.*no runtime replacement was attempted/i,
  )
  assert.equal((await store.getState()).settings.selectedPhpVersion, '8.2', 'failed request restores saved PHP selection')
  assert.equal(await runtime.databaseStatus(), 'stopped', 'the intentionally stopped database remains stopped')
  assert.equal(docker(['inspect', `${scope}-mariadb`, '--format', '{{.State.StartedAt}} {{.State.FinishedAt}}']), stoppedContainer)
  assert.deepEqual(await readdir(store.layout.backups), backupEntriesBefore, 'stopped-state preflight creates no recovery backup')
  assert.deepEqual(inventory(), projectBefore, 'stopped-state preflight creates no candidate containers or networks')
  await assertPhpVersion(siteId, '8.2')
  const stoppedSettings = await store.getState()
  await assert.rejects(
    applySettings({ ...stoppedSettings.settings, selectedWebServer: 'apache' }),
    /MariaDB is stopped.*consistent database snapshot.*Start MariaDB.*no runtime replacement was attempted/i,
  )
  assert.equal((await store.getState()).settings.selectedWebServer, 'openlitespeed', 'failed request restores saved web-server selection')
  assert.deepEqual(await readdir(store.layout.backups), backupEntriesBefore, 'stopped-state web-server preflight creates no recovery backup')
  assert.deepEqual(inventory(), projectBefore, 'stopped-state web-server preflight creates no candidate containers or networks')
  assert.equal(await runtime.databaseStatus(), 'stopped', 'PHP and server requests leave MariaDB stopped')
  assert.equal(docker(['inspect', `${scope}-mariadb`, '--format', '{{.State.StartedAt}} {{.State.FinishedAt}}']), stoppedContainer)
  await assertPhpVersion(siteId, '8.2')
  console.log('PASS stopped MariaDB blocks PHP and web-server changes before candidate creation, preserves the running PHP 8.2 runtime, and does not start the database.')

  await runtime.controlManagedService('mariadb', 'start')
  assert.equal(await db('SELECT id FROM transition_fixture.identity'), '817\n', 'database row survives a stop/start')

  const prior = await store.getState()
  const priorExtensionSelection = [...prior.settings.php.extensions]
  const prototype = Object.getPrototypeOf(runtime)
  const verifyExtensions = prototype.verifySiteCliExtensions
  prototype.verifySiteCliExtensions = async function (...args) {
    if (this !== runtime && this.scope?.includes('-candidate-'))
      throw new Error('Injected candidate extension validation failure.')
    return verifyExtensions.apply(this, args)
  }
  let failure
  try { await runtime.managePhpExtension('apcu', 'install', settings => store.saveSettings(settings)) }
  catch (error) { failure = error }
  finally { prototype.verifySiteCliExtensions = verifyExtensions }
  assert.ok(failure, 'injected candidate validation failure must reject the extension selection')
  assert.match(String(failure), /candidate validation failed|rolled back|Injected candidate extension validation failure/i)
  assert.equal((await store.getState()).settings.selectedPhpVersion, '8.2', 'candidate failure preserves the selected PHP version')
  assert.deepEqual((await store.getState()).settings.php.extensions, priorExtensionSelection, 'candidate failure restores the previous saved extension selection')
  await runtime.refresh()
  assert.equal(runtime.current().state, 'running', 'the previously verified runtime remains available after refreshing actual service state')
  await assertPhpVersion(siteId, '8.2')
  assert.equal(await db('SELECT id FROM transition_fixture.identity'), '817\n', 'candidate failure leaves the database row unchanged')
  console.log('PASS injected candidate failure rolls back to verified PHP 8.2 without changing MariaDB data.')
  finished = true
} finally {
  try { await runtime.resetRuntime(false) }
  catch (error) {
    console.error(`Exact synthetic runtime cleanup required Compose fallback: ${error instanceof Error ? error.message : String(error)}`)
    await runtime.compose(['down', '--remove-orphans'], true).catch(() => undefined)
    await runtime.databaseCompose(['down', '--remove-orphans'], true).catch(() => undefined)
  }
  runtime.dispose()
  await rm(root, { recursive: true, force: true })
  const after = inventory()
  assert.deepEqual(after, before, 'all exact task-scoped containers and networks were removed')
  for (const image of docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']).split('\n').filter(tag => /^(vhostra-runtime|vhostra-mariadb):/.test(tag) && !imagesBefore.has(tag)))
    docker(['image', 'rm', image])
}
