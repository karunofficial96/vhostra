// Opt-in Docker-backed PHP extension lifecycle acceptance; unique temporary Compose project only.
import assert from 'node:assert/strict'
import { mkdtemp, realpath, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { VhostraStore } from '../dist-electron/store.js'
import { DockerRuntimeController } from '../dist-electron/runtime.js'

const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'vhostra-extensions-'))
const root = await realpath(temporaryRoot)
const scope = `vhostra-extensions-${process.pid}`
const store = new VhostraStore(root, path.resolve('dist-welcome'))
const runtime = new DockerRuntimeController(store.layout, () => store.getState(), undefined, scope)
const docker = args => execFileSync('docker', args, { encoding: 'utf8', timeout: 30000 }).trim()
const inventory = () => ({
  containers: docker(['ps', '-a', '--filter', `name=${scope}`, '--format', '{{.ID}}']),
  networks: docker(['network', 'ls', '--filter', `name=${scope}`, '--format', '{{.ID}}']),
})
const before = inventory()
const beforeImages = new Set(docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']).split('\n').filter(Boolean))
let lastMessage = ''
runtime.subscribe(() => { const message = runtime.current().message; if (message !== lastMessage) { lastMessage = message; console.log(message) } })
const item = async id => (await runtime.listPhpExtensions()).find(extension => extension.id === id)
const expectState = async (id, expected) => {
  const actual = await item(id)
  assert.ok(actual, `${id} is present in the extension inventory`)
  for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, `${id}.${key}`)
  return actual
}
const persistSettings = settings => store.saveSettings(settings)
const xmlProbe = 'echo json_encode(array_map(static fn($name) => extension_loaded($name), explode(",", "dom,xml,xmlwriter,xmlreader,SimpleXML,libxml")));'
try {
  const siteRoot = path.join(root, 'synthetic-site')
  await mkdir(siteRoot, { recursive: true })
  await writeFile(path.join(siteRoot, 'artisan'), '<?php echo "Synthetic Artisan CLI\\n";')
  await writeFile(path.join(siteRoot, 'composer.json'), JSON.stringify({ name: 'vhostra/extension-fixture', require: { php: '>=8.3', 'ext-dom': '*', 'ext-xml': '*', 'ext-xmlwriter': '*' } }, null, 2))
  const siteState = await store.addSite({ name: 'Extension verification fixture', documentRoot: siteRoot, url: 'http://extensions-fixture.test' })
  const siteId = siteState.sites.find(site => site.documentRoot === siteRoot).id
  const { settings } = await store.getState()
  await store.saveSettings({ ...settings, selectedPhpVersion: '8.3', ports: { http: 30180, https: 30443, phpMyAdmin: 30181, mariadb: 30306, redis: 30379, memcached: 30211 } })
  await runtime.start()
  assert.ok((await runtime.listPhpExtensions()).length > 20)
  const initialPhp = await runtime.runSiteCommand(siteId, "php -r 'echo PHP_VERSION;'")
  assert.equal(initialPhp.exitCode, 0); assert.match(initialPhp.stdout, /^8\.3\./)
  const composerVersion = await runtime.runSiteCommand(siteId, 'composer --version')
  assert.equal(composerVersion.exitCode, 0); assert.match(composerVersion.stdout, /Composer version/)
  const wpVersion = await runtime.runSiteCommand(siteId, 'wp --info')
  assert.equal(wpVersion.exitCode, 0); assert.match(wpVersion.stdout, /WP-CLI version/)
  const artisan = await runtime.runSiteCommand(siteId, 'php artisan --version')
  assert.equal(artisan.exitCode, 0); assert.match(artisan.stdout, /Synthetic Artisan CLI/)

  await runtime.managePhpExtension('xml', 'install', persistSettings)
  await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
  const xmlCli = await runtime.runSiteCommand(siteId, `php -r '${xmlProbe}'`)
  assert.equal(xmlCli.exitCode, 0); assert.deepEqual(JSON.parse(xmlCli.stdout), [true, true, true, true, true, true])
  const composerInstall = await runtime.runSiteCommand(siteId, 'composer install --no-interaction --no-progress --no-scripts')
  assert.equal(composerInstall.exitCode, 0, composerInstall.stderr)
  const platform = await runtime.runSiteCommand(siteId, 'composer check-platform-reqs')
  assert.equal(platform.exitCode, 0, platform.stdout + platform.stderr)
  assert.match(platform.stdout, /ext-dom.*success/i); assert.match(platform.stdout, /ext-xml.*success/i); assert.match(platform.stdout, /ext-xmlwriter.*success/i)

  await runtime.managePhpExtension('xml', 'disable', persistSettings)
  await expectState('xml', { requested: true, installed: true, webEnabled: false, cliEnabled: false, pending: false })
  const xmlDisabledCli = await runtime.runSiteCommand(siteId, `php -r '${xmlProbe}'`)
  assert.equal(xmlDisabledCli.exitCode, 0); assert.deepEqual(JSON.parse(xmlDisabledCli.stdout), [false, false, false, false, false, true])
  await runtime.stop(); await runtime.start()
  await expectState('xml', { requested: true, installed: true, webEnabled: false, cliEnabled: false, pending: false })
  await runtime.managePhpExtension('xml', 'enable', persistSettings)
  await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })

  for (const server of ['apache', 'nginx']) {
    const current = await store.getState()
    await store.saveSettings({ ...current.settings, selectedWebServer: server })
    await runtime.restart()
    await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
    const serverCli = await runtime.runSiteCommand(siteId, `php -r '${xmlProbe}'`)
    assert.equal(serverCli.exitCode, 0); assert.deepEqual(JSON.parse(serverCli.stdout), [true, true, true, true, true, true])
    console.log(`${server} PHP-FPM web runtime and fresh Site CLI both loaded all XML modules.`)
  }

  const current = await store.getState()
  await store.saveSettings({ ...current.settings, selectedWebServer: 'openlitespeed' })
  await runtime.restart()
  const xmlState = await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false, removable: false })
  assert.match(xmlState.status, /required by the runtime/)
  await assert.rejects(runtime.managePhpExtension('xml', 'remove', persistSettings), /installed runtime package depends on it/)
  await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })

  await runtime.managePhpExtension('apcu', 'install', persistSettings)
  await expectState('apcu', { requested: true, installed: true, webEnabled: true, cliEnabled: true, removable: true, pending: false })
  await runtime.managePhpExtension('apcu', 'remove', persistSettings)
  await expectState('apcu', { requested: false, installed: false, webEnabled: false, cliEnabled: false, removable: true, pending: false })
  console.log('XML synchronization, disable/restart/enable, non-removable dependency protection, APCu removal, Composer, Artisan, WP-CLI and fresh Site CLI passed.')
} finally {
  runtime.dispose()
  try { await runtime.resetRuntime(false); await runtime.pauseBackgroundWork() }
  finally { await rm(root, { recursive: true, force: true }) }
  assert.deepEqual(inventory(), before, 'Extension fixture containers/networks must be removed exactly')
  for (const image of docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']).split('\n').filter(tag => /^(vhostra-runtime|vhostra-mariadb):/.test(tag) && !beforeImages.has(tag)))
    docker(['image', 'rm', image])
}
