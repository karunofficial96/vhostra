// Sequential, isolated acceptance. Never operates the real Vhostra profile.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod, copyFile, stat, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync, spawnSync } from 'node:child_process'
import { VhostraStore } from '../dist-electron/store.js'
import { DockerRuntimeController } from '../dist-electron/runtime.js'
process.env.BUILDKIT_PROGRESS = 'plain'
process.env.COMPOSE_PROGRESS = 'plain'
const profile = await mkdtemp(path.join(os.tmpdir(), 'vhostra-persistent-'))
const project = await mkdtemp(path.join(os.tmpdir(), 'vhostra-wp-localhost-'))
const laravelProject = await mkdtemp(path.join(os.tmpdir(), 'vhostra-laravel-localhost-'))
const scope = `vhostra-persistent-${process.pid}`
const store = new VhostraStore(profile, path.resolve('dist-welcome'))
let runtime = new DockerRuntimeController(store.layout, () => store.getState(), undefined, scope)
const docker = args => execFileSync('docker', args, { encoding: 'utf8', timeout: 120000 })
const siteCliContainers = () => docker(['ps', '-a', '--filter', 'label=com.vhostra.managed=true', '--filter', 'label=com.vhostra.purpose=site-cli', '--format', '{{.ID}}']).trim().split('\n').filter(Boolean).sort()
const makeRemovable = async directory => {
  await chmod(directory, 0o700).catch(() => {})
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name)
    if (entry.isDirectory()) await makeRemovable(child)
    else await chmod(child, 0o600).catch(() => {})
  }
}
const unrelated = () => docker(['ps', '-a', '--format', '{{.ID}} {{.Names}} {{.State}}']).split('\n').filter(line => line && !line.includes(scope)).sort()
const original = unrelated()
const cli = (...args) => execFileSync(process.execPath, ['scripts/vhostra.mjs', ...args], { env: { ...process.env, VHOSTRA_USER_DATA: profile, VHOSTRA_RUNTIME_PROJECT: scope }, encoding: 'utf8', timeout: 180000 })
const siteCli = (cwd, ...args) => execFileSync(process.execPath, [path.resolve('scripts/vhostra.mjs'), ...args], { cwd, env: { ...process.env, VHOSTRA_USER_DATA: profile, VHOSTRA_RUNTIME_PROJECT: scope }, encoding: 'utf8', timeout: 180000 })
const sql = statement => runtime.databaseCompose(['exec', '-T', 'mariadb', 'mariadb', '-uroot', '-N', '-e', statement])
const waitForMariaDbStatus = async wanted => {
  const expected = new RegExp(`MariaDB:.*Status: ${wanted}`)
  let output = ''
  for (let attempt = 0; attempt < 120; attempt++) {
    output = cli('status', 'mariadb')
    if (expected.test(output)) return output
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.match(output, expected)
}
const request = (resource = '/probe.php', hostname = 'wordpress.test') => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: 32180, path: resource, headers: { Host: `${hostname}:32180` }, timeout: 15000 }, response => {
    let text = ''; response.on('data', chunk => { text += chunk }); response.on('end', () => resolve({ status: response.statusCode, text }));
  }).on('error', reject)
})
let succeeded = false
let last = ''
const subscribe = () => runtime.subscribe(() => { const message = runtime.current().message; if (message !== last) { console.log(message); last = message } })
subscribe()
try {
  console.log(`Fixture profile: ${profile}; scope: ${scope}`)
  const { settings } = await store.getState()
  settings.selectedPhpVersion = '8.4'; settings.selectedWebServer = 'nginx'
  settings.ports = { http: 32180, https: 32443, phpMyAdmin: 32181, mariadb: 32306, redis: 32379, memcached: 32211 }
  settings.php.extensions = ['apcu', 'intl', 'mbstring', 'xml', 'zip']; settings.php.opcacheEnabled = false
  settings.optionalServices = { redis: true, memcached: true }
  await store.saveSettings(settings)
  await chmod(project, 0o755)
  await writeFile(path.join(project, 'sentinel'), 'external files retained')
  await store.addSite({ name: 'Imported WordPress', url: 'http://wordpress.test:32180/', documentRoot: project, aliases: ['www.wordpress.test'] })
  // Official WordPress source downloaded once into this disposable test fixture.
  if (process.env.VHOSTRA_TEST_WP_ARCHIVE) await copyFile(process.env.VHOSTRA_TEST_WP_ARCHIVE, path.join(profile,'wordpress.tgz'));
  else execFileSync('curl', ['-fsSL', '--max-time', '90', '--retry', '2', '-o', path.join(profile, 'wordpress.tgz'), 'https://wordpress.org/wordpress-6.8.3.tar.gz'], { timeout: 120000 })
  execFileSync('tar', ['-xzf', path.join(profile, 'wordpress.tgz'), '--strip-components=1', '-C', project])
  await writeFile(path.join(project, 'wp-config.php'), `<?php
  define('DB_NAME','wp_fixture'); define('DB_USER','wp_fixture_user'); define('DB_PASSWORD','isolated-fixture-password'); define('DB_HOST','localhost');
  define('DB_CHARSET','utf8mb4'); define('DB_COLLATE',''); define('WP_HOME','http://wordpress.test:32180'); define('WP_SITEURL','http://wordpress.test:32180');
  define('DISABLE_WP_CRON',true); define('WP_HTTP_BLOCK_EXTERNAL',true); $table_prefix='wp_';
  define('AUTH_KEY','isolated-test-auth-key'); define('SECURE_AUTH_KEY','isolated-test-secure-auth');
  define('LOGGED_IN_KEY','isolated-test-logged-in'); define('NONCE_KEY','isolated-test-nonce');
  define('ABSPATH', __DIR__ . '/'); require_once ABSPATH . 'wp-settings.php';`)
  await writeFile(path.join(project, 'probe.php'), `<?php
  define('DB_HOST','localhost');
  foreach (['localhost','127.0.0.1','localhost:3306'] as $host) {
    $parts=explode(':',$host); $db=new mysqli($parts[0],'wp_fixture_user','isolated-fixture-password','wp_fixture',3306);
    echo $host . ':mysqli:' . $db->query("SELECT value FROM identity_probe WHERE id=1")->fetch_row()[0] . "\\n";
  }
  foreach (['localhost','127.0.0.1'] as $host) {
    $db=new PDO("mysql:host=$host;port=3306;dbname=wp_fixture",'wp_fixture_user','isolated-fixture-password');
    echo $host . ':pdo:' . $db->query("SELECT value FROM identity_probe WHERE id=1")->fetchColumn() . "\\n";
  }
  echo 'redis:' . (new Redis())->connect('localhost',${settings.ports.redis}) . "\\n";
  $cache=new Memcached(); $cache->addServer('localhost',${settings.ports.memcached}); $cache->set('fixture','ok'); echo 'memcached:' . $cache->get('fixture');`)
  await runtime.controlManagedService('mariadb', 'start')
  assert.equal((await runtime.listManagedServices()).find(row => row.id === 'mariadb').state, 'running')
  assert.equal((await runtime.listManagedServices()).find(row => row.id === 'web').state, 'not-created')
  await runtime.start()
  assert.equal(await runtime.compose(['exec', '-T', 'runtime', '/bin/sh', '-c', `printf '%s' '<?php echo "safe-php-stdin";' | /usr/bin/php84 -q /dev/stdin`]), 'safe-php-stdin')
  assert.match(await runtime.compose(['exec', '-T', 'runtime', '/usr/bin/php84', '-r', 'echo ini_get("mysqli.default_socket");']), /\/run\/mysqld\/mysqld\.sock/)
  const runtimeDirectory = path.join(profile, 'Vhostra', 'runtime')
  const directInput = execFileSync('docker', ['compose', '--project-name', scope, '--project-directory', runtimeDirectory, '--env-file', path.join(runtimeDirectory, '.env'), '--file', path.join(runtimeDirectory, 'compose.yml'), 'exec', '-T', 'runtime', '/usr/bin/php84', '-q', '/dev/stdin'], { input: '<?php echo "direct-php-stdin";', encoding: 'utf8', timeout: 30000 })
  assert.equal(directInput, 'direct-php-stdin')
  await runtime.createDatabase({ name: 'wp_fixture', charset: 'utf8mb4', username: 'wp_fixture_user', password: 'isolated-fixture-password' })
  // Force localhost-only authentication: no network-host grant substitutions.
  await sql("CREATE ROLE fixture_reader; GRANT SELECT ON wp_fixture.* TO fixture_reader; GRANT fixture_reader TO 'wp_fixture_user'@'localhost'; SET DEFAULT ROLE fixture_reader FOR 'wp_fixture_user'@'localhost';")
  await runtime.start()
  const host = (await store.getState()).virtualHosts.find(host => host.hostname === 'wordpress.test')
  const wpInstall = `define('WP_INSTALLING', true); $_SERVER['HTTP_HOST']='wordpress.test:32180'; $_SERVER['REQUEST_METHOD']='GET'; require '/var/www/vhostra/${host.id}/wp-load.php'; require '/var/www/vhostra/${host.id}/wp-admin/includes/upgrade.php'; wp_install('Vhostra Localhost Import', 'fixture_admin', 'fixture@example.invalid', false, '', 'isolated-wp-admin-password'); echo 'wordpress-installed';`
  await writeFile(path.join(project, 'install-fixture.php'), '<?php ' + wpInstall);
  assert.match(docker(['exec', `${scope}-runtime-1`, '/usr/local/lsws/lsphp84/bin/lsphp', '-q', `/var/www/vhostra/${host.id}/install-fixture.php`]), /wordpress-installed/);
  await rm(path.join(project, 'install-fixture.php'))
  await sql("USE wp_fixture; CREATE TABLE identity_probe (id INT PRIMARY KEY, value VARCHAR(32)); INSERT INTO identity_probe VALUES (1,'preserved');")
  const dump = path.join(profile, 'wordpress.sql')
  await runtime.exportDatabase('wp_fixture', dump)
  await sql('DROP DATABASE wp_fixture; CREATE DATABASE wp_fixture;')
  assert.equal((await runtime.importDatabase('wp_fixture', dump)).database, 'wp_fixture')
  const invalid = path.join(profile, 'bad.sql'); await writeFile(invalid, 'THIS IS NOT VALID SQL;')
  await assert.rejects(runtime.importDatabase('wp_fixture', invalid), /ERROR|syntax/i); await runtime.refresh()
  const identity = await sql("SELECT user,host,is_role FROM mysql.user WHERE user IN ('wp_fixture_user','fixture_reader'); SHOW GRANTS FOR 'wp_fixture_user'@'localhost'; SHOW GRANTS FOR fixture_reader; SELECT value FROM wp_fixture.identity_probe;")
  const siteId = (await store.getState()).sites.find(site => site.name === 'Imported WordPress').id
  const initialCliContainers = siteCliContainers()
  const projectOwner = await stat(project)
  const ownerResult = await runtime.runSiteCommand(siteId, 'id -u && id -g')
  assert.equal(ownerResult.exitCode, 0, ownerResult.output)
  assert.deepEqual(ownerResult.stdout.trim().split(/\s+/), [String(projectOwner.uid), String(projectOwner.gid)])
  assert.deepEqual(siteCliContainers(), initialCliContainers, 'Site command containers are removed after success')
  const command = async (text, expected) => {
    const result = await runtime.runSiteCommand(siteId, text)
    assert.equal(result.exitCode, 0, `${text}: ${result.output}`)
    if (expected) assert.match(result.output, expected)
    assert.deepEqual(siteCliContainers(), initialCliContainers, 'Site command containers are removed after completion')
    return result.output
  }
  await command('wp --info', /WP-CLI version:\s*3\.0\.1/)
  await command('wp core version', /6\.8\.3/)
  await command('wp core is-installed')
  await command('wp plugin list --format=json', /akismet|hello-dolly|\[\]/)
  await command('wp theme list --format=json', /twentytwenty|\[\]/)
  await command('wp option get siteurl', /http:\/\/wordpress\.test:32180/)
  await command('composer --version', /Composer version 2\.11\.3/)
  await command('php --version', /PHP 8\.4/)
  await mkdir(path.join(project, 'wp-content'), { recursive: true })
  assert.match(siteCli(path.join(project, 'wp-content'), 'wp', 'core', 'version'), /6\.8\.3/)
  assert.match(siteCli(profile, 'wp', '--site', 'wordpress.test', 'core', 'version'), /6\.8\.3/)
  assert.match(siteCli(project, 'composer', '--version'), /Composer version 2\.11\.3/)
  assert.match(siteCli(project, 'php', '--version'), /PHP 8\.4/)
  const argumentSentinel = path.join(project, 'site-cli-argument-sentinel')
  const forwarded = `words with spaces; touch /workspace/${path.basename(argumentSentinel)}`
  assert.equal(siteCli(project, 'php', '-r', 'echo $argv[1];', forwarded), forwarded, 'external CLI arguments preserve spaces and shell metacharacters as data')
  await assert.rejects(stat(argumentSentinel), { code: 'ENOENT' }, 'forwarded arguments do not execute as shell syntax')
  const nonzero = spawnSync(process.execPath, [path.resolve('scripts/vhostra.mjs'), 'php', '--site', 'wordpress.test', '-r', 'exit(23);'], { env: { ...process.env, VHOSTRA_USER_DATA: profile, VHOSTRA_RUNTIME_PROJECT: scope }, encoding: 'utf8', timeout: 180000 })
  assert.equal(nonzero.status, 23, `${nonzero.stdout}${nonzero.stderr}`)
  assert.deepEqual(siteCliContainers(), initialCliContainers, 'failed commands also remove their temporary container')
  const cancelController = new AbortController()
  const cancellation = runtime.runSiteCommand(siteId, 'sleep 30', { signal: cancelController.signal })
  await new Promise(resolve => setTimeout(resolve, 250))
  cancelController.abort()
  const canceled = await cancellation
  assert.equal(canceled.exitCode, 130)
  assert.deepEqual(siteCliContainers(), initialCliContainers, 'cancellation removes its temporary command container')
  await command('pwd && test -f wp-config.php && test ! -e /var/www/vhostra', /\/workspace/)
  await chmod(laravelProject, 0o755)
  await store.addSite({ name: 'Laravel Fixture', url: 'http://laravel.test:32180/', documentRoot: laravelProject })
  await runtime.applyConfiguration()
  const laravelSiteId = (await store.getState()).sites.find(site => site.name === 'Laravel Fixture').id
  const laravel = await runtime.runSiteCommand(laravelSiteId, 'composer create-project laravel/laravel . --no-interaction --prefer-dist --no-progress')
  assert.equal(laravel.exitCode, 0, laravel.output)
  assert.match(laravel.output, /Project created successfully|Installing laravel\/laravel/)
  let laravelEnv = await readFile(path.join(laravelProject, '.env'), 'utf8')
  laravelEnv = laravelEnv.replace(/^APP_URL=.*/m, 'APP_URL=http://laravel.test:32180')
  for (const [key, value] of Object.entries({ DB_CONNECTION: 'mysql', DB_HOST: 'localhost', DB_PORT: '3306', DB_DATABASE: 'laravel_fixture', DB_USERNAME: 'laravel_fixture_user', DB_PASSWORD: 'isolated-laravel-password' })) {
    laravelEnv = laravelEnv.replace(new RegExp(`^#?\\s*${key}=.*$`, 'm'), `${key}=${value}`)
  }
  await writeFile(path.join(laravelProject, '.env'), laravelEnv)
  await runtime.createDatabase({ name: 'laravel_fixture', charset: 'utf8mb4', username: 'laravel_fixture_user', password: 'isolated-laravel-password' })
  await writeFile(path.join(laravelProject, 'routes', 'web.php'), `<?php\nuse Illuminate\\Support\\Facades\\Route;\nRoute::get('/fixture-route', fn () => response('Laravel runtime OK'));\n`)
  assert.match(siteCli(path.join(laravelProject, 'routes'), 'php', 'artisan', '--version'), /Laravel Framework/)
  const laravelMigrate = await runtime.runSiteCommand(laravelSiteId, 'php artisan config:clear && php artisan migrate --force')
  assert.equal(laravelMigrate.exitCode, 0, laravelMigrate.output)
  const laravelSite = (await store.getState()).sites.find(site => site.id === laravelSiteId)
  await store.updateSite({ ...laravelSite })
  assert.equal((await store.getState()).sites.find(site => site.id === laravelSiteId).framework, 'laravel')
  assert.equal((await store.getState()).virtualHosts.find(host => host.id === laravelSite.vhostId).runtimeDocumentRoot, `/var/www/vhostra/${laravelSite.vhostId}/public`)
  await runtime.applyConfiguration()
  const containerId = docker(['inspect', `${scope}-mariadb`, '--format', '{{.Id}}'])
  const dbConfig = await readFile(path.join(store.layout.runtime.mariaDb, 'vhostra.cnf'), 'utf8')
  const definitions = JSON.stringify((await store.getState()).virtualHosts)
  const verify = async label => {
    const response = await request(); assert.equal(response.status, 200, response.text)
    for (const token of ['localhost:mysqli:preserved', '127.0.0.1:mysqli:preserved', 'localhost:3306:mysqli:preserved', 'localhost:pdo:preserved', '127.0.0.1:pdo:preserved', 'redis:1', 'memcached:ok']) assert.ok(response.text.includes(token), `${label}: ${token}: ${response.text}`)
    const wordpress = await request('/'); assert.equal(wordpress.status, 200, wordpress.text.slice(0,500)); assert.match(wordpress.text, /Vhostra Localhost Import/); assert.doesNotMatch(wordpress.text, /Error establishing a database connection/)
    const laravelResponse = await request('/fixture-route', 'laravel.test'); assert.equal(laravelResponse.status, 200, laravelResponse.text); assert.equal(laravelResponse.text, 'Laravel runtime OK')
    assert.match(await sql('SHOW TABLES FROM laravel_fixture'), /migrations/)
    assert.equal(await sql("SELECT user,host,is_role FROM mysql.user WHERE user IN ('wp_fixture_user','fixture_reader'); SHOW GRANTS FOR 'wp_fixture_user'@'localhost'; SHOW GRANTS FOR fixture_reader; SELECT value FROM wp_fixture.identity_probe;"), identity)
    assert.equal(docker(['inspect', `${scope}-mariadb`, '--format', '{{.Id}}']), containerId)
    assert.equal(await readFile(path.join(store.layout.runtime.mariaDb, 'vhostra.cnf'), 'utf8'), dbConfig)
    assert.equal(JSON.stringify((await store.getState()).virtualHosts), definitions)
    assert.equal(await readFile(path.join(project,'sentinel'),'utf8'), 'external files retained')
    const pma = await fetch(`http://localhost:32181/phpmyadmin/index.php?route=/server/databases`); const html=await pma.text(); assert.equal(pma.status,200); assert.match(html,/wp_fixture/)
    assert.ok((await runtime.listPhpExtensions()).find(row=>row.id==='intl').enabled)
    console.log(`PASS ${label}: actual imported WordPress, mysqli/PDO both hosts, user/role/grants/data/container identity, phpMyAdmin, caches and extensions`)
  }
  await verify('initial imported database')
  for (const [label, server, php] of [['PHP switch','nginx','8.5'], ['server switch','apache','8.5'], ['combined switch','openlitespeed','8.4']]) {
    const state = await store.getState(); await store.saveSettings({ ...state.settings, selectedWebServer: server, selectedPhpVersion: php }); await runtime.applyConfiguration(); await verify(label)
  }
  for (const action of ['stop','start','restart']) { cli(action,'mariadb'); await waitForMariaDbStatus(action === 'stop' ? 'Stopped' : 'Running') }
  for (const action of ['stop','start','restart']) { cli(action); if (action === 'stop') assert.equal(await runtime.allServicesStopped(), true); else assert.match(cli('status'), /MariaDB/) }
  assert.equal(await sql('SELECT value FROM wp_fixture.identity_probe'), 'preserved\n')
  await runtime.resetRuntime(true); await runtime.pauseBackgroundWork(); runtime.dispose(); await store.resetConfiguration(true)
  assert.equal((await store.getState()).sites.length,3)
  runtime=new DockerRuntimeController(store.layout,()=>store.getState(),undefined,scope); subscribe()
  assert.equal((await runtime.listManagedServices()).find(row=>row.id==='mariadb').state,'running')
  assert.equal(await sql('SELECT value FROM wp_fixture.identity_probe'), 'preserved\n')
  await store.saveSettings(settings); await runtime.start(); await verify('Keep reset and reconciliation')
  await runtime.resetRuntime(false); await store.resetConfiguration(false)
  assert.equal((await store.getState()).sites.length,1)
  assert.equal(await readFile(path.join(project,'sentinel'),'utf8'),'external files retained')
  await runtime.controlManagedService('mariadb','start'); assert.equal((await runtime.listDatabases()).includes('wp_fixture'),false)
  console.log('PASS Remove reset creates fresh DB state and preserves external files')
  assert.deepEqual(unrelated(),original)
  succeeded=true
} finally {
  if (await stat(path.join(profile,'Vhostra','runtime','compose.yml')).then(()=>true,()=>false)) {
    await runtime.resetRuntime(false).catch(error=>console.error('Scoped fixture cleanup:',error.message))
  }
  runtime.dispose()
  if (succeeded) {
    for (const fixture of [profile, project, laravelProject]) {
      await makeRemovable(fixture).catch(() => {})
      await rm(fixture,{recursive:true,force:true}).catch(error => {
        if (!process.env.CI) throw error
        console.error(`CI fixture cleanup deferred to the scoped workflow cleanup: ${error.message}`)
      })
    }
  }
  else console.error(`Retained failure fixture: ${profile}; WordPress root: ${project}; Laravel root: ${laravelProject}`)
  assert.deepEqual(unrelated(),original)
}
