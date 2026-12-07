// Opt-in selected-server acceptance test; never uses the live Vhostra project.
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import https from 'node:https'
const listen = (server, port) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
const close = server => new Promise(resolve => server.close(resolve))
const tlsProbe = (port, hostname) => new Promise((resolve, reject) => {
  https.get({ host: '127.0.0.1', port, path: '/article/tls-probe', headers: { Host: hostname }, rejectUnauthorized: false }, response => {
    let body = ''; response.on('data', chunk => { body += chunk }); response.on('end', () => resolve({ status: response.statusCode, body }));
  }).on('error', reject);
})
const fetchHost = (url, options) => new Promise((resolve, reject) => {
  const request = http.get(url, options, response => {
    let body = ''; response.setEncoding('utf8'); response.on('data', chunk => { body += chunk });
    response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: async () => body }));
  }); request.on('error', reject);
})
import { mkdtemp, rm, writeFile, chmod, readFile, readlink, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseNativeConfiguration } from '../dist-electron/config-import.js'
import { VhostraStore } from '../dist-electron/store.js'
import { DockerRuntimeController } from '../dist-electron/runtime.js'
const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-servers-'))
const siteRoot = await mkdtemp(path.join(os.tmpdir(), 'vhostra-permalinks-'))
const scope = `vhostra-servers-${process.pid}`
const store = new VhostraStore(root)
const runtime = new DockerRuntimeController(store.layout, () => store.getState(), undefined, scope)
let lastMessage = ''
let streamedLines = 0
let completed = false
let printedLines = 0
runtime.subscribe(() => {
  const snapshot = runtime.current()
  if (snapshot.message !== lastMessage) { lastMessage = snapshot.message; console.log(snapshot.message) }
  if (snapshot.progress) {
    for (const line of snapshot.progress.lines.slice(Math.max(0, snapshot.progress.lines.length - (snapshot.progress.total - printedLines)))) console.log(line)
    printedLines = snapshot.progress.total
    streamedLines = Math.max(streamedLines, snapshot.progress.total)
    assert.doesNotMatch(snapshot.progress.lines.join('\n'), /(?:MARIADB_ROOT_PASSWORD|VHOSTRA_PMA_PASSWORD|VHOSTRA_PMA_BLOWFISH_SECRET)=[^*\s]/)
  }
})
let httpsOwner
try {
  const { settings } = await store.getState()
  settings.selectedPhpVersion = '8.3'
  settings.ports = { http: 29180, https: 29443, phpMyAdmin: 29181, mariadb: 29306, redis: 29379, memcached: 29211 }
  await store.saveSettings(settings)
  await chmod(siteRoot, 0o755)
  await writeFile(path.join(siteRoot, 'index.php'), '<?php echo "permalink:" . $_SERVER["REQUEST_URI"] . ":php:" . PHP_VERSION;')
  await writeFile(path.join(siteRoot, '.htaccess'), 'RewriteEngine On\nRewriteCond %{REQUEST_FILENAME} !-f\nRewriteCond %{REQUEST_FILENAME} !-d\nRewriteRule . /index.php [L]\n')
  for (const [server, hostname, config] of [
    ['apache', 'permalink.test', `<VirtualHost *:80>\nServerName permalink.test\nServerAlias www.permalink.test\nDocumentRoot "${siteRoot}"\nRewriteEngine On\n</VirtualHost>`],
    ['nginx', 'nginx-import.test', `server { server_name nginx-import.test www.nginx-import.test; root ${siteRoot}; index index.php index.html; location / { try_files $uri $uri/ /index.php?$query_string; } }`],
    ['openlitespeed', 'ols-import.test', `vhDomain ols-import.test\nvhAliases www.ols-import.test\ndocRoot ${siteRoot}\nrewrite {\n enable 1\n}`],
    ['litespeed-enterprise', 'enterprise-import.test', `vhDomain enterprise-import.test\nvhAliases www.enterprise-import.test\ndocRoot ${siteRoot}\nrewrite {\n enable 1\n}`],
  ]) {
    const preview = parseNativeConfiguration(config, `/previous/${hostname}.conf`, server)
    assert.notEqual(preview.status, 'Invalid', JSON.stringify(preview))
    await store.importNative(preview)
  }
  // The server acceptance test probes HTTPS on each selected server. Make that
  // intent explicit in the imported Site records so an HTTP-only fixture does
  // not accidentally pass through OpenLiteSpeed's default vhost mapping.
  for (const site of (await store.getState()).sites.filter(site => !site.builtIn)) {
    const host = (await store.getState()).virtualHosts.find(item => item.id === site.vhostId)
    const url = new URL(site.url); url.protocol = 'https:'
    await store.updateSite({ id: site.id, name: site.name, documentRoot: site.documentRoot, url: url.toString(), aliases: host?.aliases })
  }
  const canonicalBefore = JSON.stringify((await store.getState()).virtualHosts)

  const requiredOwner = net.createServer(socket => socket.destroy())
  await listen(requiredOwner, settings.ports.http)
  try { await assert.rejects(runtime.start(), /required ports are already in use/) }
  finally { await close(requiredOwner) }
  httpsOwner = net.createServer(socket => socket.destroy())
  await listen(httpsOwner, settings.ports.https)
  for (const server of ['openlitespeed', 'apache', 'nginx']) {
    const current = await store.getState()
    await store.saveSettings({ ...current.settings, selectedWebServer: server })
    if (server === 'openlitespeed') {
      await runtime.start()
      await runtime.start() // Already-running owned ports must remain valid for Start.
      assert.equal(runtime.current().progress, undefined)
      assert.ok(streamedLines > 5, 'Actual Docker/stage output must have streamed')
      assert.match(runtime.current().message, /HTTPS is unavailable/)
      assert.ok(httpsOwner.listening, 'HTTPS owner must be preserved')
      await close(httpsOwner)
      await runtime.restart()
      await runtime.createDatabase({ name: 'server_probe', charset: 'utf8mb4', username: 'server_probe_user', password: 'server-probe-test-password' })
      const certificateRoot = store.layout.certificates.directory
      const currentCertificate = path.join(certificateRoot, 'current')
      const previousVersion = await readlink(currentCertificate)
      const previousPem = await readFile(path.join(certificateRoot, previousVersion, 'server.pem'), 'utf8')
      await writeFile(path.join(certificateRoot, 'renew-now'), '')
      await runtime.restart()
      assert.notEqual(await readlink(currentCertificate), previousVersion, 'renewal must atomically switch the current certificate symlink')
      assert.notEqual(await readFile(path.join(currentCertificate, 'server.pem'), 'utf8'), previousPem, 'renewal must activate a new certificate')
      assert.equal(await readFile(path.join(certificateRoot, previousVersion, 'server.pem'), 'utf8'), previousPem, 'renewal must retain the prior certificate version')
      console.log('Local certificate renewal atomically switched to a verified version and retained the prior certificate.')
    } else await runtime.restart()
    const tlsHostname = { openlitespeed: 'ols-import.test', apache: 'permalink.test', nginx: 'nginx-import.test' }[server]
    const tls = await tlsProbe(settings.ports.https, tlsHostname)
    assert.equal(tls.status, 200)
    assert.match(tls.body, /permalink:\/article\/tls-probe:php:8\.3/)
    assert.doesNotMatch(runtime.current().message, /HTTPS is unavailable/)
    const response = await fetchHost('http://127.0.0.1:29180/article/example?probe=1', { headers: { Host: 'permalink.test' } })
    const html = await response.text()
    if (response.status !== 200) {
      console.log('Direct PHP:', await (await fetchHost('http://127.0.0.1:29180/index.php', { headers: { Host: 'permalink.test' } })).text())
      console.log(execFileSync('docker', ['exec', `${scope}-runtime-1`, 'sh', '-lc', 'cat /etc/vhostra/openlitespeed/vhostra-maps.conf; cat /etc/vhostra/openlitespeed/sites/*.conf; head -90 /usr/local/lsws/logs/error.log; grep -A10 listener /usr/local/lsws/conf/httpd_config.conf; ls -ld /var/www/vhostra/*; cat /var/www/vhostra/*/index.php']).toString())
    }
    assert.equal(response.status, 200, `${server}: ${html}`)
    assert.match(html, /permalink:.*php:8\.3/)
    const redirectHost = (await store.getState()).virtualHosts.find(host => host.hostname === tlsHostname)
    await store.setVirtualHostHttpsRedirect(redirectHost.id, true)
    await runtime.restart()
    const redirect = await fetchHost('http://127.0.0.1:29180/article/redirect?probe=1', { headers: { Host: tlsHostname } })
    assert.equal(redirect.status, 301, `${server} HTTP must redirect only after the HTTPS listener is healthy`)
    assert.equal(redirect.headers.location, `https://${tlsHostname}:29443/article/redirect?probe=1`)
    await store.setVirtualHostHttpsRedirect(redirectHost.id, false)
    await runtime.restart()
    const processName = server === 'openlitespeed' ? 'openlitespeed' : server === 'apache' ? 'httpd' : 'nginx'
    execFileSync('docker', ['exec', `${scope}-runtime-1`, 'pgrep', '-x', processName])
    assert.equal(JSON.stringify((await store.getState()).virtualHosts), canonicalBefore)
    const generated = await readdir(store.layout.configuration.generated)
    assert.deepEqual(generated.filter(name => name.endsWith('-vhosts.conf')), [`${server}-vhosts.conf`])
    for (const hostname of ['www.permalink.test', 'nginx-import.test', 'www.nginx-import.test', 'ols-import.test', 'www.ols-import.test', 'enterprise-import.test', 'www.enterprise-import.test']) {
      const response = await fetchHost('http://127.0.0.1:29180/article/imported?probe=1', { headers: { Host: hostname } })
      assert.equal(response.status, 200, `${server} imported alias ${hostname}`)
      assert.match(await response.text(), /permalink:.*php:8\.3/)
    }
    console.log(`${server} selected listener, PHP, phpMyAdmin, and permalink routing passed.`)
  }
  const phpBefore = await store.getState()
  await store.saveSettings({ ...phpBefore.settings, selectedPhpVersion: '8.4' })
  await runtime.restart()
  const phpResponse = await fetchHost('http://127.0.0.1:29180/vhostra-health.php', { headers: { Host: 'localhost' } })
  assert.match(await phpResponse.text(), /vhostra-php-fpm:8\.4/)
  assert.ok((await runtime.listDatabases()).includes('server_probe'))
  console.log('PHP 8.3 to 8.4 candidate promotion preserved the existing database.')
  const cliEnvironment = { ...process.env, VHOSTRA_USER_DATA: root, VHOSTRA_RUNTIME_PROJECT: scope }
  execFileSync(process.execPath, ['scripts/vhostra.mjs', 'cwebp', 'disable'], { env: cliEnvironment })
  assert.equal((await store.getState()).settings.php.cwebpEnabled, false)
  assert.equal((await runtime.getCwebpStatus()).installed, false)
  execFileSync(process.execPath, ['scripts/vhostra.mjs', 'cwebp', 'enable'], { env: cliEnvironment })
  assert.equal((await store.getState()).settings.php.cwebpEnabled, true)
  assert.equal((await runtime.getCwebpStatus()).installed, true)
  assert.equal(execFileSync('docker', ['exec', `${scope}-runtime-1`, 'sh', '-c', "find /var/cache/dnf -type f \\( -name '*.rpm' -o -name '*.solv' -o -name '*.solvx' -o -name '*.sqlite' -o -name 'repomd.xml' -o -name 'modules.yaml*' \\) -print 2>/dev/null"], { encoding: 'utf8' }).trim(), '', 'Tool install must not retain DNF metadata or packages')
  console.log('cwebp CLI disable/enable, real binary state, persisted selection and DNF-cache cleanup passed.')
  for (const id of ['redis', 'memcached']) {
    execFileSync(process.execPath, ['scripts/vhostra.mjs', 'service', id, 'enable'], { env: cliEnvironment })
    await runtime.refresh()
    assert.equal((await runtime.listManagedServices()).find(service => service.id === id).state, 'running')
    assert.equal((await runtime.controlManagedService(id, 'stop')).find(service => service.id === id).state, 'stopped')
    assert.equal((await runtime.controlManagedService(id, 'start')).find(service => service.id === id).state, 'running')
    execFileSync(process.execPath, ['scripts/vhostra.mjs', 'service', id, 'restart'], { env: cliEnvironment })
    execFileSync(process.execPath, ['scripts/vhostra.mjs', 'service', id, 'disable'], { env: cliEnvironment })
    assert.equal((await store.getState()).settings.optionalServices[id], false)
    console.log(`${id} CLI enable/restart/disable and shared controller stop/start passed.`)
  }
  const before = await store.getState()
  const generatedBeforeRollback = await readFile(path.join(store.layout.configuration.generated, 'nginx-vhosts.conf'), 'utf8')
  const health = runtime.healthCheck.bind(runtime)
  runtime.healthCheck = async (server, verified) => {
    if (server === 'apache' && !verified) throw new Error('Injected final promotion health failure')
    return health(server, verified)
  }
  await store.saveSettings({ ...before.settings, selectedWebServer: 'apache' })
  await assert.rejects(runtime.restart(), /rolled back/)
  await store.saveSettings(before.settings)
  runtime.healthCheck = health
  assert.equal(await readFile(path.join(store.layout.configuration.generated, 'nginx-vhosts.conf'), 'utf8'), generatedBeforeRollback)
  assert.ok(!(await readdir(store.layout.configuration.generated)).includes('apache-vhosts.conf'))
  assert.equal((await fetchHost('http://127.0.0.1:29180/vhostra-health.php', { headers: { Host: 'localhost' } })).status, 200)
  execFileSync('docker', ['exec', `${scope}-runtime-1`, 'pgrep', '-x', 'nginx'])
  console.log('Candidate promotion health failure restored the prior Nginx runtime.')
  await runtime.stop()
  await store.saveSettings({ ...before.settings, selectedWebServer: 'openlitespeed' })
  await runtime.applyConfiguration()
  assert.equal(runtime.current().state, 'stopped')
  assert.deepEqual((await readdir(store.layout.configuration.generated)).filter(name => name.endsWith('-vhosts.conf')), ['openlitespeed-vhosts.conf'])
  assert.equal(JSON.stringify((await store.getState()).virtualHosts), canonicalBefore)
  console.log('Stopped server switch validated a candidate, retained canonical JSON/data and returned to stopped state.')
  completed = true
} finally {
  runtime.dispose()
  if (httpsOwner?.listening) await close(httpsOwner)
  const runtimeRoot = path.dirname(store.layout.runtime.apache)
  if (!completed) { console.error(`Failure diagnostics retained at ${root}`); try { console.error(execFileSync('docker', ['logs', '--tail', '100', `${scope}-runtime-1`], { encoding: 'utf8' })) } catch {} }
  try { await runtime.resetRuntime(false); await runtime.pauseBackgroundWork() }
  finally { await Promise.all([root, siteRoot].map(directory => rm(directory, { recursive: true, force: true }))) }
}
