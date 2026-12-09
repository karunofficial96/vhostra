import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { VhostraStore } from '../dist-electron/store.js'
import { parseHosts } from '../dist-electron/hosts.js'

test('persists site definitions and preserves document-root files on removal', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-store-'))
  try {
    const store = new VhostraStore(directory)
    const first = await store.getState()
    assert.equal(first.settings.selectedWebServer, 'openlitespeed')
    assert.equal(first.settings.selectedPhpVersion, '8.5')
    assert.equal(first.settings.php.cwebpEnabled, true)
    assert.equal(first.settings.startup.serviceStartMode, 'on-open')
    assert.equal(first.settings.startup.closeBehavior, 'minimize-to-tray')
    const localhost = first.sites.find(site => site.builtIn === 'localhost')
    assert.ok(localhost)
    assert.equal(localhost.url, 'http://localhost/')
    await access(path.join(localhost.documentRoot, 'index.html'))
    await assert.rejects(() => store.removeSite(localhost.id), /protected/)
    const created = await store.addSite({ name: 'Example', documentRoot: '/projects/example/public', url: 'http://example.local', framework: 'Laravel' })
    assert.equal(created.sites.length, 2)
    assert.equal(created.virtualHosts.find(vhost => vhost.id === created.sites.find(site => site.name === 'Example').vhostId).hostname, 'example.local')
    await store.saveSettings({ schemaVersion: 1, selectedWebServer: 'apache', selectedPhpVersion: '8.5', optionalServices: { redis: true, memcached: false }, startup: { launchAtLogin: false, serviceStartMode: 'manual', closeBehavior: 'keep-services' }, php: { extensions: [], opcacheEnabled: true, cwebpEnabled: true }, ports: { http: 80, https: 443, mariadb: 3306, redis: 6379, memcached: 11211, phpMyAdmin: 9080 } })
    const reloaded = await new VhostraStore(directory).getState()
    assert.equal(reloaded.settings.selectedWebServer, 'apache')
    assert.equal(reloaded.settings.startup.closeBehavior, 'keep-services')
    assert.equal(reloaded.sites.find(site => site.name === 'Example').documentRoot, '/projects/example/public')
    await store.removeSite(created.sites.find(site => site.name === 'Example').id)
    assert.equal((await store.getState()).sites.length, 1)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('profile reset preserves retained MariaDB migration generations', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-reset-migration-backup-'))
  try {
    const store = new VhostraStore(path.join(directory, 'profile'))
    await store.getState()
    const active = store.layout.persistentData.mariaDb
    const retained = path.join(path.dirname(active), 'mariadb-alma10-0123456789abcdef')
    await mkdir(active, { recursive: true }); await writeFile(path.join(active, 'active-data'), 'active')
    await mkdir(retained, { recursive: true }); await writeFile(path.join(retained, 'migration-backup'), 'preserve')
    await store.resetConfiguration(false)
    await assert.rejects(access(path.join(active, 'active-data')))
    assert.equal(await readFile(path.join(retained, 'migration-backup'), 'utf8'), 'preserve')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('only accepts credential-free HTTP(S) URLs for external site opening', () => {
  assert.doesNotThrow(() => VhostraStore.validateUrl('https://project.local:8443'))
  assert.doesNotThrow(() => VhostraStore.validateUrl('example.test'))
  assert.throws(() => VhostraStore.validateUrl('file:///etc/passwd'))
  assert.throws(() => VhostraStore.validateUrl('https://user:secret@project.local'))
  assert.throws(() => VhostraStore.validateUrl('https://http://project.test'))
  assert.throws(() => VhostraStore.validateUrl('bad_domain.test'))
})

test('Add Site defaults bare local domains to HTTP and preserves explicit HTTPS with normalized duplicate checks', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-site-url-'))
  const documentRoot = path.join(directory, 'project')
  try {
    await mkdir(documentRoot)
    const store = new VhostraStore(path.join(directory, 'profile'))
    const httpState = await store.addSite({ name: 'HTTP site', documentRoot, url: ' Example.Test ' })
    const httpSite = httpState.sites.find(site => site.name === 'HTTP site')
    assert.equal(httpSite.url, 'http://example.test/')
    assert.equal(httpState.virtualHosts.find(host => host.id === httpSite.vhostId).https.enabled, false)
    await assert.rejects(() => store.addSite({ name: 'Duplicate', documentRoot, url: 'http://EXAMPLE.test' }), /already belongs/)

    const httpsState = await store.addSite({ name: 'HTTPS site', documentRoot, url: 'HTTPS://Secure.Test' })
    const httpsSite = httpsState.sites.find(site => site.name === 'HTTPS site')
    assert.equal(httpsSite.url, 'https://secure.test/')
    assert.equal(httpsState.virtualHosts.find(host => host.id === httpsSite.vhostId).https.enabled, true)
    await assert.rejects(() => store.addSite({ name: 'Duplicate secure', documentRoot, url: 'https://secure.test/' }), /already belongs/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('invalid Add Site input is rejected before a record or virtual-host file is created', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-site-preflight-'))
  const documentRoot = path.join(directory, 'project')
  try {
    await mkdir(documentRoot)
    const store = new VhostraStore(path.join(directory, 'profile'))
    await store.getState()
    const before = (await readdir(store.layout.sites)).sort()
    await assert.rejects(() => store.addSite({ name: 'Invalid site', documentRoot, url: 'file:///etc/passwd' }), /valid local domain|HTTP or HTTPS/)
    assert.deepEqual((await readdir(store.layout.sites)).sort(), before)
    assert.equal((await readdir(store.layout.logs)).includes('sites'), false)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a post-record creation failure rolls back the new Site definition and leaves document-root files intact', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-site-rollback-'))
  const documentRoot = path.join(directory, 'project')
  try {
    await mkdir(documentRoot)
    await writeFile(path.join(documentRoot, 'sentinel.txt'), 'user content')
    const store = new VhostraStore(path.join(directory, 'profile'))
    await store.getState()
    store.writeLocalhostWelcome = async () => { throw new Error('injected welcome render failure') }
    await assert.rejects(() => store.addSite({ name: 'Rollback site', documentRoot, url: 'rollback.test' }), /Site creation failed.*injected welcome render failure/)
    assert.ok(!(await store.getState()).sites.some(site => site.name === 'Rollback site'))
    assert.equal(await readFile(path.join(documentRoot, 'sentinel.txt'), 'utf8'), 'user content')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('legacy startup checkboxes migrate to one mode without losing other preferences', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-startup-migration-'))
  try {
    const store = new VhostraStore(directory)
    const original = (await store.getState()).settings
    for (const [legacy, expected] of [
      [{ launchAtLogin: false, startServicesOnLaunch: true, startServicesAfterLogin: false }, 'on-open'],
      [{ launchAtLogin: false, startServicesOnLaunch: false, startServicesAfterLogin: false }, 'manual'],
      [{ launchAtLogin: false, startServicesOnLaunch: true, startServicesAfterLogin: true }, 'after-login'],
      [{ launchAtLogin: true, startServicesOnLaunch: true, startServicesAfterLogin: true }, 'after-login'],
    ]) {
      await writeFile(store.layout.settings, JSON.stringify({ ...original, selectedWebServer: 'nginx', startup: { ...legacy, closeBehavior: 'keep-services' } }))
      const migrated = (await new VhostraStore(directory).getState()).settings
      assert.equal(migrated.startup.serviceStartMode, expected)
      assert.equal(migrated.startup.launchAtLogin, false)
      assert.equal(migrated.selectedWebServer, 'nginx')
      assert.equal(migrated.startup.closeBehavior, 'keep-services')
      const saved = JSON.parse(await readFile(store.layout.settings, 'utf8'))
      assert.equal('startServicesOnLaunch' in saved.startup, false)
      assert.equal('startServicesAfterLogin' in saved.startup, false)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('valid startup choices persist and login services clear window launch without modifying data', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-login-persistence-'))
  try {
    const store = new VhostraStore(directory)
    const original = await store.getState()
    const marker = path.join(directory, 'database-preservation-marker')
    await writeFile(marker, 'database data')
    for (const mode of ['manual', 'on-open', 'after-login']) for (const launchAtLogin of [false, true]) {
      await store.saveSettings({ ...original.settings, startup: { ...original.settings.startup, launchAtLogin, serviceStartMode: mode } })
      const reloaded = await new VhostraStore(directory).getState()
      assert.equal(reloaded.settings.startup.launchAtLogin, mode === 'after-login' ? false : launchAtLogin)
      assert.equal(reloaded.settings.startup.serviceStartMode, mode)
      assert.deepEqual(reloaded.sites.map(site => site.id), original.sites.map(site => site.id))
      assert.equal(await readFile(marker, 'utf8'), 'database data')
    }
    const saved = (await store.getState()).settings
    await store.saveSettings({ ...saved, startup: { ...saved.startup, serviceStartMode: 'manual' } })
    assert.equal((await new VhostraStore(directory).getState()).settings.startup.launchAtLogin, false)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('incompatible saved startup settings are repaired without resetting other preferences', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-startup-repair-'))
  try {
    const store = new VhostraStore(directory)
    const original = (await store.getState()).settings
    await writeFile(store.layout.settings, JSON.stringify({ ...original, selectedWebServer: 'nginx', startup: { ...original.startup, launchAtLogin: true, serviceStartMode: 'after-login' } }))
    const repaired = (await new VhostraStore(directory).getState()).settings
    assert.equal(repaired.startup.launchAtLogin, false)
    assert.equal(repaired.startup.serviceStartMode, 'after-login')
    assert.equal(repaired.selectedWebServer, 'nginx')
    assert.equal(JSON.parse(await readFile(store.layout.settings, 'utf8')).startup.launchAtLogin, false)
    await writeFile(store.layout.settings, JSON.stringify({ ...original, selectedWebServer: 'apache', startup: { ...original.startup, serviceStartMode: 'invalid' } }))
    const normalized = (await new VhostraStore(directory).getState()).settings
    assert.equal(normalized.startup.serviceStartMode, 'on-open')
    assert.equal(normalized.selectedWebServer, 'apache')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('database import readiness updates only Sites associated with that database', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-db-preview-'))
  try {
    const store = new VhostraStore(directory)
    const first = (await store.addSite({ name: 'CMS', documentRoot: '/projects/cms', url: 'http://cms.local', database: { name: 'cms_db', importExpected: true } })).sites.find(site => site.name === 'CMS')
    const second = (await store.addSite({ name: 'Other', documentRoot: '/projects/other', url: 'http://other.local', database: { name: 'other_db', importExpected: true } })).sites.find(site => site.name === 'Other')
    const staticSite = (await store.addSite({ name: 'Static', documentRoot: '/projects/static', url: 'http://static.local' })).sites.find(site => site.name === 'Static')
    assert.equal(first.database.ready, false)
    assert.equal(staticSite.database, undefined)
    assert.deepEqual(await store.markDatabaseImported('cms_db'), [first.id])
    const reloaded = await new VhostraStore(directory).getState()
    assert.equal(reloaded.sites.find(site => site.id === first.id).database.ready, true)
    assert.equal(reloaded.sites.find(site => site.id === second.id).database.ready, false)
    assert.deepEqual(await store.markDatabaseImported('cms_db'), [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('parses hosts entries without treating comments or unrelated aliases as mappings', () => {
  const entries = parseHosts('# keep this comment\n127.0.0.1 localhost project.test # Vhostra\n192.168.1.8 existing.test\n')
  assert.deepEqual([...entries.get('project.test')], ['127.0.0.1'])
  assert.deepEqual([...entries.get('existing.test')], ['192.168.1.8'])
  assert.equal(entries.has('vhostra'), false)
})

test('copies offline welcome fonts, logos and service assets into the localhost document root', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-welcome-'))
  try {
    const store = new VhostraStore(directory, path.resolve('dist-welcome'))
    const state = await store.getState()
    const localhost = state.sites.find(site => site.builtIn === 'localhost')
    assert.ok(localhost)
    const page = await readFile(path.join(localhost.documentRoot, 'index.html'), 'utf8')
    assert.match(page, /services\/openlitespeed\.png/)
    assert.match(page, /vhostra-logo-dark\.png/)
    await access(path.join(localhost.documentRoot, 'services', 'openlitespeed.png'))
    await access(path.join(localhost.documentRoot, 'fonts', 'roboto-400.ttf'))
    assert.ok((await readdir(localhost.documentRoot)).includes('vhostra-logo-dark.png'))
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('migrates only Vhostra-owned configuration after a verified copy', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-migrate-'))
  const destination = await mkdtemp(path.join(os.tmpdir(), 'vhostra-migrate-destination-'))
  try {
    const store = new VhostraStore(directory)
    await store.getState()
    const externalRoot = path.join(directory, 'external-site')
    await mkdir(externalRoot)
    await writeFile(path.join(externalRoot, 'keep.txt'), 'site files stay external')
    const result = await store.migrateConfiguration(destination)
    assert.equal(result.root, path.join(destination, 'Vhostra'))
    await access(path.join(result.root, 'settings.json'))
    assert.equal(await readFile(path.join(externalRoot, 'keep.txt'), 'utf8'), 'site files stay external')
    const reloaded = new VhostraStore(directory)
    assert.equal(reloaded.layout.root, result.root)
    const localhost = (await reloaded.getState()).sites.find(site => site.builtIn === 'localhost')
    assert.ok(localhost.documentRoot.startsWith(result.root + path.sep))
    await access(path.join(localhost.documentRoot, 'index.html'))
  } finally { await rm(directory, { recursive: true, force: true }); await rm(destination, { recursive: true, force: true }) }
})

test('configuration migration retains source and restores pointer on runtime validation failure', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-rollback-'))
  const destination = await mkdtemp(path.join(os.tmpdir(), 'vhostra-rollback-destination-'))
  try {
    const store = new VhostraStore(directory)
    await store.getState(); const original = store.layout.root
    await assert.rejects(store.migrateConfiguration(destination, async () => { throw Error('Health check failed') }), /rolled back/)
    assert.equal(store.layout.root, original)
    assert.equal(new VhostraStore(directory).layout.root, original)
    await access(path.join(original, 'settings.json'))
    await store.getState()
  } finally { await rm(directory, { recursive: true, force: true }); await rm(destination, { recursive: true, force: true }) }
})


test('rejects duplicate service ports before saving settings', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-ports-'))
  try {
    const store = new VhostraStore(directory)
    const { settings } = await store.getState()
    await assert.rejects(store.saveSettings({ ...settings, ports: { ...settings.ports, phpMyAdmin: settings.ports.http } }), /distinct host port/)
    assert.equal((await store.getState()).settings.ports.phpMyAdmin, settings.ports.phpMyAdmin)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('site saves reject hostname and alias collisions and protect localhost updates', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-hostname-'))
  try {
    const store = new VhostraStore(directory)
    const initial = await store.getState()
    const localhost = initial.sites.find(site => site.builtIn)
    await assert.rejects(store.updateSite({ ...localhost, url: 'http://renamed.test' }), /protected/)
    await store.addSite({ name: 'First', documentRoot: '/projects/first', url: 'http://first.test', aliases: ['shared.test'] })
    await assert.rejects(store.addSite({ name: 'Second', documentRoot: '/projects/second', url: 'http://shared.test' }), /already belongs/)
    await assert.rejects(store.addSite({ name: 'Second', documentRoot: '/projects/second', url: 'http://second.test', aliases: ['FIRST.TEST'] }), /already belongs/)
    const first = (await store.getState()).sites.find(site => site.name === 'First')
    await store.updateSite({ ...first, name: 'First renamed' })
    assert.deepEqual((await store.getState()).virtualHosts.find(host => host.id === first.vhostId).aliases, ['shared.test'])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('duplicate aliases and external hosts conflicts reject saves before writing', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-host-preflight-'))
  try {
    const store = new VhostraStore(directory, undefined, async names => { if (names.includes('external.test')) throw Error('Hosts-file conflict') })
    await store.getState()
    await assert.rejects(store.addSite({ name: 'Duplicate', documentRoot: '/projects/test', url: 'http://one.test', aliases: ['ONE.TEST'] }), /Duplicate/)
    await assert.rejects(store.addSite({ name: 'Conflict', documentRoot: '/projects/test', url: 'http://external.test' }), /Hosts-file conflict/)
    assert.equal((await store.getState()).sites.length, 1)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('concurrent site creation cannot acquire the same hostname twice', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-concurrent-hosts-'))
  try {
    const store = new VhostraStore(directory)
    const input = { name: 'Concurrent', documentRoot: '/projects/example', url: 'http://same.test' }
    const results = await Promise.allSettled([store.addSite(input), store.addSite(input)])
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
    assert.equal((await store.getState()).virtualHosts.filter(host => host.hostname === 'same.test').length, 1)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('configuration import preflights every host before saving any definition', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-import-hosts-'))
  try {
    const store = new VhostraStore(directory, undefined, async names => { if (names.includes('conflict.test')) throw Error('Hosts-file conflict') })
    const sites = ['valid.test', 'conflict.test'].map((hostname, index) => ({ id: String(index), vhostId: String(index), name: hostname, url: `http://${hostname}`, documentRoot: '/projects/test' }))
    const source = path.join(directory, 'import.json')
    await writeFile(source, JSON.stringify({ manifest: { format: 'vhostra/config-bundle', schemaVersion: 1, entries: [] }, configuration: { sites, virtualHosts: sites.map(site => ({ id: site.vhostId, hostname: site.name, aliases: [], documentRoot: site.documentRoot, https: { enabled: false } })) } }))
    await assert.rejects(store.importBundle(source), /Hosts-file conflict/)
    assert.equal((await store.getState()).sites.length, 1)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('migration emits real copy, verification, switch and rollback stages', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vhostra-migration-stage-'))
  const destination = await mkdtemp(path.join(os.tmpdir(), 'vhostra-migration-stage-destination-'))
  try {
    const store = new VhostraStore(directory); const stages = []
    await assert.rejects(store.migrateConfiguration(destination, async () => { throw Error('health failure') }, message => stages.push(message)), /rolled back/)
    assert.match(stages.join('\n'), /Copying.*\nVerifying.*\nSwitching.*\nValidating.*\nRolling back/s)
  } finally { await rm(directory, { recursive: true, force: true }); await rm(destination, { recursive: true, force: true }) }
})

test('first-run configuration root uses the canonical default and persists an exact selected folder', async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'vhostra-onboarding-path-'))
  const destination = await mkdtemp(path.join(os.tmpdir(), 'vhostra-onboarding-destination-'))
  try {
    const store = new VhostraStore(profile)
    assert.equal(store.layout.root, path.join(profile, 'Vhostra'))
    await store.getState()
    const selectedRoot = path.join(destination, 'ChosenConfiguration')
    await mkdir(selectedRoot) // Native Browse selects an existing empty directory.
    const result = await store.migrateConfigurationRoot(selectedRoot)
    assert.equal(result.root, selectedRoot)
    assert.equal(new VhostraStore(profile).layout.root, selectedRoot)
    await access(path.join(selectedRoot, 'settings.json'))
  } finally {
    await rm(profile, { recursive: true, force: true })
    await rm(destination, { recursive: true, force: true })
  }
})
