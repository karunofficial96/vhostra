// Isolated Docker runtime matrix for the selected web PHP and fresh Site CLI PHP.
// Run with `node test/php-extension-compatibility.mjs`; optional env vars narrow
// the matrix or select Docker's already-configured platform emulation.
import assert from 'node:assert/strict'
import { mkdtemp, realpath, mkdir, writeFile, appendFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { VhostraStore } from '../dist-electron/store.js'
import { DockerRuntimeController } from '../dist-electron/runtime.js'

const allVersions = ['8.4', '8.1', '8.2', '8.3', '8.5']
const versions = process.env.VHOSTRA_MATRIX_PHP ? process.env.VHOSTRA_MATRIX_PHP.split(',').map(value => value.trim()).filter(Boolean) : allVersions
const servers = process.env.VHOSTRA_MATRIX_SERVERS?.split(',').filter(Boolean) ?? ['openlitespeed', 'apache', 'nginx']
const platform = process.env.VHOSTRA_MATRIX_PLATFORM
if (platform) process.env.DOCKER_DEFAULT_PLATFORM = platform
const skipMutations = process.env.VHOSTRA_MATRIX_SKIP_MUTATIONS === '1'
const scope = `vhostra-php-matrix-${process.pid}`
const databaseScope = `${scope}-database`
const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'vhostra-php-matrix-'))
const root = await realpath(temporaryRoot)
const store = new VhostraStore(root, path.resolve('dist-welcome'))
const runtime = new DockerRuntimeController(store.layout, () => store.getState(), undefined, scope)
const docker = args => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000 }).trim()
const inventory = () => ({
  containers: docker(['ps', '-a', '--filter', `name=${scope}`, '--format', '{{.ID}}']),
  databaseContainers: docker(['ps', '-a', '--filter', `label=com.docker.compose.project=${databaseScope}`, '--format', '{{.ID}}']),
  networks: docker(['network', 'ls', '--filter', `name=${scope}`, '--format', '{{.ID}}']),
  databaseNetworks: docker(['network', 'ls', '--filter', `name=${databaseScope}`, '--format', '{{.ID}}']),
})
const before = inventory()
const beforeImages = new Set(docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']).split('\n').filter(Boolean))
let previousMessage = ''
runtime.subscribe(() => {
  const message = runtime.current().message
  if (message && message !== previousMessage) { previousMessage = message; console.log(message) }
})
const item = async id => (await runtime.listPhpExtensions()).find(extension => extension.id === id)
const expectState = async (id, expected) => {
  const actual = await item(id)
  assert.ok(actual, `${id} is present in the ${platform ?? 'native'} PHP ${currentPhp} inventory`)
  for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, `${id}.${key} on PHP ${currentPhp}`)
  return actual
}
const persistSettings = settings => store.saveSettings(settings)
const xmlProbe = 'echo json_encode(array_map(static fn($name) => extension_loaded($name), explode(",", "dom,xml,xmlwriter,xmlreader,SimpleXML,libxml")));'
const xmlExpected = [true, true, true, true, true, true]
const modules = async siteId => {
  const result = await runtime.runSiteCommand(siteId, `php -r '${xmlProbe}'`)
  assert.equal(result.exitCode, 0, result.stdout + result.stderr)
  return JSON.parse(result.stdout)
}
const loadedModules = async siteId => {
  const result = await runtime.runSiteCommand(siteId, `php -r 'echo json_encode(array_map("strtolower", get_loaded_extensions()));'`)
  assert.equal(result.exitCode, 0, result.stdout + result.stderr)
  return new Set(JSON.parse(result.stdout).map(value => value.toLowerCase().replace(/^zend[ _-]?/, '').replace(/[ _]/g, '-')))
}
const frameworkFor = php => php.startsWith('8.1') ? null : php.startsWith('8.2') ? '^12.0' : '^13.0'
let currentPhp = versions[0]

try {
  const siteRoot = path.join(root, 'synthetic-site')
  await mkdir(siteRoot, { recursive: true })
  const siteState = await store.addSite({ name: 'PHP compatibility fixture', documentRoot: siteRoot, url: 'http://php-matrix.test' })
  const siteId = siteState.sites.find(site => site.documentRoot === siteRoot).id
  await mkdir(path.join(siteRoot, 'wp-fixture/wp-includes'), { recursive: true })
  await writeFile(path.join(siteRoot, 'wp-fixture/wp-includes/version.php'), `<?php\n$wp_version = '6.8.3';\n$wp_db_version = 60421;\n`)
  const ports = { http: 31800, https: 31801, phpMyAdmin: 31802, mariadb: 31803, redis: 31804, memcached: 31805 }
  const initial = await store.getState()
  await store.saveSettings({
    ...initial.settings,
    selectedPhpVersion: currentPhp,
    selectedWebServer: 'openlitespeed',
    ports,
    optionalServices: process.env.VHOSTRA_MATRIX_OPTIONAL_SERVICES === '1'
      ? { ...initial.settings.optionalServices, redis: true, memcached: true }
      : initial.settings.optionalServices,
    php: { ...initial.settings.php, extensions: skipMutations ? ['xml', 'zip'] : [], disabledExtensions: [] },
  })
  await runtime.start()

  for (let versionIndex = 0; versionIndex < versions.length; versionIndex += 1) {
    currentPhp = versions[versionIndex]
    const stateBefore = await store.getState()
    if (stateBefore.settings.selectedPhpVersion !== currentPhp) {
      await store.saveSettings({ ...stateBefore.settings, selectedPhpVersion: currentPhp })
      try {
        await runtime.restart()
      } catch (error) {
        console.error(runtime.current().progress?.lines.slice(-80).join('\n') ?? 'No candidate progress detail was retained.')
        throw error
      }
    }

    const php = await runtime.runSiteCommand(siteId, 'php -r \'echo PHP_VERSION;\'')
    assert.equal(php.exitCode, 0, php.stdout + php.stderr)
    assert.match(php.stdout, new RegExp(`^${currentPhp.replace('.', '\\.')}\\.`))
    let extInventory = await runtime.listPhpExtensions()
    assert.ok(extInventory.length > 20, `PHP ${currentPhp} extension inventory is available`)
    const xmlBefore = extInventory.find(extension => extension.id === 'xml')
    assert.ok(xmlBefore, `XML inventory exists for PHP ${currentPhp}`)
    console.log(`PHP ${currentPhp} catalog: ${extInventory.filter(extension => extension.category === 'available').length} installable extensions; XML removable=${xmlBefore.removable}.`)
    const representative = new Set(['gd', 'intl', 'mbstring', 'zip', 'bcmath', 'soap', 'apcu', 'imagick'])
    console.log(`PHP ${currentPhp} representative catalog: ${extInventory.filter(extension => representative.has(extension.id)).map(extension => `${extension.id}[${extension.category}; removable=${extension.removable}; web=${extension.webEnabled}; cli=${extension.cliEnabled}]`).join(', ') || '(none)'}.`)

    if (versionIndex === 0 && !skipMutations) {
      await runtime.managePhpExtension('xml', 'install', persistSettings)
    }
    await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
    assert.deepEqual(await modules(siteId), xmlExpected, `XML modules match in web and Site CLI for PHP ${currentPhp}`)
    extInventory = await runtime.listPhpExtensions()
    const cliLoadedModules = await loadedModules(siteId)
    const builtInAndShared = new Map([
      ['mysql', ['mysqli', 'pdo-mysql']], ['opcache', ['opcache']], ['redis', ['redis']],
      ['memcached', ['memcached']], ['pdo-sqlite', ['pdo-sqlite']], ['sqlite3', ['sqlite3']],
    ])
    for (const [id, moduleNames] of builtInAndShared) {
      const status = extInventory.find(extension => extension.id === id)
      if (!status) { console.log(`PHP ${currentPhp} ${id}: not reported by the both-SAPI inventory.`); continue }
      const cliAvailable = moduleNames.every(name => cliLoadedModules.has(name))
      assert.equal(status.cliEnabled, cliAvailable, `PHP ${currentPhp} ${id} inventory matches loaded Site CLI modules`)
      console.log(`PHP ${currentPhp} ${id}: web=${status.webEnabled}, CLI=${cliAvailable}, installed-both=${status.installed}, category=${status.category}, removable=${status.removable}.`)
    }
    if (process.env.VHOSTRA_MATRIX_OPTIONAL_SERVICES === '1') {
      for (const id of ['redis', 'memcached'])
        await expectState(id, { installed: true, webEnabled: true, cliEnabled: true, removable: false, pending: false })
    }
    const xml = await item('xml')
    if (!skipMutations && currentPhp === '8.4' && !xml.removable) {
      assert.match(xml.status, /required by the runtime/i)
      await assert.rejects(runtime.managePhpExtension('xml', 'remove', persistSettings), /installed runtime package depends on it/)
      await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
    } else if (!skipMutations && currentPhp === '8.4') {
      await runtime.managePhpExtension('xml', 'remove', persistSettings)
      await expectState('xml', { requested: false, installed: false, webEnabled: false, cliEnabled: false, pending: false })
      assert.deepEqual(await modules(siteId), [false, false, false, false, false, true], `Removing the optional XML package preserves libxml on PHP ${currentPhp}`)
      await runtime.managePhpExtension('xml', 'install', persistSettings)
      await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
      assert.deepEqual(await modules(siteId), xmlExpected, `Reinstalling XML restores the module set on PHP ${currentPhp}`)
      console.log(`PASS PHP ${currentPhp}: removable XML RPM was removed without removing core libxml, then reinstalled.`)
    }

    if (!skipMutations && currentPhp === '8.4') {
      await runtime.managePhpExtension('xml', 'disable', persistSettings)
      await expectState('xml', { requested: true, installed: true, webEnabled: false, cliEnabled: false, pending: false })
      assert.deepEqual(await modules(siteId), [false, false, false, false, false, true])
      await runtime.stop()
      await runtime.start()
      await expectState('xml', { requested: true, installed: true, webEnabled: false, cliEnabled: false, pending: false })
      assert.deepEqual(await modules(siteId), [false, false, false, false, false, true])
      await runtime.managePhpExtension('xml', 'enable', persistSettings)
      await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
      assert.deepEqual(await modules(siteId), xmlExpected)
      console.log('PASS PHP 8.4 XML disable/restart/re-enable preserved core libxml and synchronized both SAPIs.')
    }

    // Probe representative package mappings in the real selected PHP image.
    // Only packages in the image's both-SAPI catalog are selected.
    const extras = (!skipMutations || process.env.VHOSTRA_MATRIX_INSTALL_REPRESENTATIVE === '1') && (currentPhp === '8.4' || versions.length === 1)
      ? extInventory.filter(extension => representative.has(extension.id) && extension.category === 'available' && extension.removable).map(extension => extension.id).sort()
      : []
    console.log(`PHP ${currentPhp} representative packages available to both SAPIs: ${extras.join(', ') || '(none)'}.`)
    if (extras.length) {
      const beforeExtras = await store.getState()
      await store.saveSettings({ ...beforeExtras.settings, php: { ...beforeExtras.settings.php, extensions: [...new Set([...beforeExtras.settings.php.extensions, ...extras])].sort() } })
      await runtime.restart()
      for (const id of extras) await expectState(id, { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
      const loadedExtras = await runtime.runSiteCommand(siteId, `php -r 'echo json_encode(array_map(static fn($name) => extension_loaded($name), ${JSON.stringify(extras)}));'`)
      assert.equal(loadedExtras.exitCode, 0, loadedExtras.stdout + loadedExtras.stderr)
      assert.ok(JSON.parse(loadedExtras.stdout).every(Boolean), `PHP ${currentPhp} representative CLI modules load`)
      // The project, runtime image, and database are temporary; leave the
      // verified package set in place for the web-server matrix and remove the
      // entire scope in finally instead of paying for a second candidate build.
    }

    // Use a real framework version compatible with the PHP under test. Laravel
    // 13 is intentionally never resolved on PHP 8.1 or 8.2.
    const laravelConstraint = frameworkFor(currentPhp)
    await rm(path.join(siteRoot, 'vendor'), { recursive: true, force: true })
    await rm(path.join(siteRoot, 'composer.lock'), { force: true })
    for (const directory of ['bootstrap/cache', 'routes', 'storage/framework/cache/data', 'storage/framework/sessions', 'storage/framework/views', 'storage/logs'])
      await mkdir(path.join(siteRoot, directory), { recursive: true })
    await mkdir(path.join(siteRoot, 'dev-platform-fixture'), { recursive: true })
    await writeFile(path.join(siteRoot, 'dev-platform-fixture/composer.json'), JSON.stringify({
      name: 'vhostra/dev-platform-fixture',
      version: '1.0.0',
      require: { php: '>=8.1', 'ext-xmlreader': '*' },
    }, null, 2))
    const productionRequirements = { php: '>=8.1 <9.0', 'ext-dom': '*', 'ext-xml': '*', 'ext-xmlwriter': '*' }
    if (laravelConstraint) productionRequirements['laravel/framework'] = laravelConstraint
    await writeFile(path.join(siteRoot, 'composer.json'), JSON.stringify({
      name: 'vhostra/php-runtime-fixture',
      repositories: [{ type: 'path', url: 'dev-platform-fixture', options: { symlink: true } }],
      require: productionRequirements,
      'require-dev': { 'vhostra/dev-platform-fixture': '*' },
      autoload: { 'psr-4': { 'App\\': 'app/' } },
    }, null, 2))
    await writeFile(path.join(siteRoot, 'routes/web.php'), '<?php\n')
    if (laravelConstraint === null) {
      await writeFile(path.join(siteRoot, 'artisan'), `#!/usr/bin/env php\n<?php\necho "Synthetic Artisan fixture PHP ".PHP_VERSION."\\n";\n`)
    } else {
      await writeFile(path.join(siteRoot, 'bootstrap/app.php'), `<?php\nreturn \\Illuminate\\Foundation\\Application::configure(basePath: dirname(__DIR__))->withRouting(web: dirname(__DIR__).'/routes/web.php')->withMiddleware(static function (\\Illuminate\\Foundation\\Configuration\\Middleware $middleware): void {})->withExceptions(static function (\\Illuminate\\Foundation\\Configuration\\Exceptions $exceptions): void {})->create();\n`)
      await writeFile(path.join(siteRoot, 'artisan'), `#!/usr/bin/env php\n<?php\nrequire __DIR__.'/vendor/autoload.php';\n$app = require_once __DIR__.'/bootstrap/app.php';\nexit($app->handleCommand(new \\Symfony\\Component\\Console\\Input\\ArgvInput));\n`)
    }
    const composerInstall = await runtime.runSiteCommand(siteId, 'composer install --no-interaction --no-progress --no-scripts --prefer-dist')
    assert.equal(composerInstall.exitCode, 0, composerInstall.stdout + composerInstall.stderr)
    const platformFull = await runtime.runSiteCommand(siteId, 'composer check-platform-reqs')
    assert.equal(platformFull.exitCode, 0, platformFull.stdout + platformFull.stderr)
    assert.match(platformFull.stdout, /ext-dom.*success/i)
    assert.match(platformFull.stdout, /ext-xml.*success/i)
    assert.match(platformFull.stdout, /ext-xmlwriter.*success/i)
    const platformProd = await runtime.runSiteCommand(siteId, 'composer check-platform-reqs --no-dev')
    assert.equal(platformProd.exitCode, 0, platformProd.stdout + platformProd.stderr)
    const artisan = await runtime.runSiteCommand(siteId, 'php artisan --version')
    assert.equal(artisan.exitCode, 0, artisan.stdout + artisan.stderr)
    assert.match(artisan.stdout, laravelConstraint ? /Laravel Framework|Laravel/i : /Synthetic Artisan fixture PHP/)
    const wp = await runtime.runSiteCommand(siteId, 'wp --path=wp-fixture core version')
    assert.equal(wp.exitCode, 0, wp.stdout + wp.stderr)
    const wordpressVersion = await runtime.runSiteCommand(siteId, 'php -r \'require "wp-fixture/wp-includes/version.php"; echo $wp_version;\'')
    assert.equal(wordpressVersion.exitCode, 0, wordpressVersion.stdout + wordpressVersion.stderr)
    assert.equal(wordpressVersion.stdout, '6.8.3')

    const stateWithExtras = await store.getState()
    if (stateWithExtras.settings.php.extensions.includes('zip')) await expectState('zip', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })

    for (const server of servers) {
      const configured = await store.getState()
      if (configured.settings.selectedWebServer !== server) {
        await store.saveSettings({ ...configured.settings, selectedWebServer: server })
        await runtime.restart()
      }
      const webXml = await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
      assert.equal(webXml.webEnabled, true)
      assert.deepEqual(await modules(siteId), xmlExpected)
      assert.equal(runtime.current().state, 'running')
      console.log(`PASS PHP ${currentPhp} + ${server} (${platform ?? 'native arm64'}): web XML modules and fresh Site CLI agree.`)
    }

    // Exercise persistent runtime settings across a stop/start on every version.
    await runtime.stop()
    await runtime.start(false)
    await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
    assert.deepEqual(await modules(siteId), xmlExpected)

    // Full container recreation is checked on the priority GoMarket version.
    if (!skipMutations && currentPhp === '8.4') {
      await runtime.resetRuntime(true)
      await runtime.start()
      await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
      assert.deepEqual(await modules(siteId), xmlExpected)
      console.log('PASS PHP 8.4 runtime container recreation preserved the selected XML package and INI state.')

      // Make only a disposable candidate image fail its final Dockerfile step.
      // This exercises the real extension transaction and candidate recovery,
      // while leaving the checked-in image source and active runtime untouched.
      const beforeFailure = await store.getState()
      const prototype = Object.getPrototypeOf(runtime)
      const originalGenerate = prototype.generate
      prototype.generate = async function (...args) {
        const result = await originalGenerate.apply(this, args)
        if (this !== runtime && this.scope?.includes('-candidate-')) {
          await appendFile(path.join(path.dirname(this.layout.runtime.apache), 'image', 'Dockerfile'), '\nRUN false\n')
        }
        return result
      }
      let candidateFailure
      try {
        await runtime.managePhpExtension('apcu', 'install', persistSettings)
      } catch (error) {
        candidateFailure = error
      } finally {
        prototype.generate = originalGenerate
      }
      assert.ok(candidateFailure, 'The deliberately failing candidate is rejected.')
      const afterFailure = await store.getState()
      assert.deepEqual(afterFailure.settings.php.extensions, beforeFailure.settings.php.extensions)
      await runtime.start()
      assert.equal(runtime.current().state, 'running')
      await expectState('xml', { requested: true, installed: true, webEnabled: true, cliEnabled: true, pending: false })
      assert.deepEqual(await modules(siteId), xmlExpected)
      console.log('PASS PHP 8.4 rejected the failing candidate, rolled back extension settings, and recovered the verified runtime.')
    }
  }

  console.log(`PHP compatibility matrix passed for ${versions.join(', ')} across ${servers.join(', ')} on ${platform ?? 'native linux/arm64'}.`)
} finally {
  try { await runtime.resetRuntime(false).catch(() => {}); await runtime.pauseBackgroundWork() }
  finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
  assert.deepEqual(inventory(), before, 'Matrix fixture containers/networks must be removed exactly')
  for (const image of docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']).split('\n').filter(tag => /^(vhostra-runtime|vhostra-mariadb):/.test(tag) && !beforeImages.has(tag)))
    docker(['image', 'rm', image])
}
