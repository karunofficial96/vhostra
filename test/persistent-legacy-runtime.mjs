// Isolated application-driven MariaDB datadir migration from a local legacy
// 11.8 image to the pinned AlmaLinux 10 MariaDB image. Never uses live data.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { VhostraStore } from '../dist-electron/store.js'
import { DockerRuntimeController } from '../dist-electron/runtime.js'

const profile = await mkdtemp(path.join(os.tmpdir(), 'vhostra-legacy-db-'))
const scope = `vhostra-legacy-${process.pid}`
const legacyImage = process.env.VHOSTRA_LEGACY_MARIADB_IMAGE || 'vhostra-mariadb:build-334d3e32df22f0d7aeb83c4d'
const store = new VhostraStore(profile, path.resolve('dist-welcome'))
const runtime = new DockerRuntimeController(
  store.layout, () => store.getState(), undefined, scope, undefined, undefined, async () => true,
)
const docker = (args, input) => execFileSync('docker', args, { encoding: 'utf8', input, timeout: 120000 })
const sql = statement => runtime.databaseCompose(['exec', '-T', 'mariadb', 'mariadb', '-uroot', '-N', '-e', statement])
const unrelated = () => docker(['ps', '-a', '--format', '{{.ID}} {{.Names}} {{.State}}']).split('\n').filter(Boolean).sort()
const originalContainers = unrelated()
let succeeded = false

try {
  const { settings } = await store.getState()
  settings.ports = { http: 32180, https: 32443, phpMyAdmin: 32181, mariadb: 33306, redis: 33379, memcached: 33211 }
  await store.saveSettings(settings)

  const databaseRoot = store.layout.runtime.mariaDb
  const dataPath = store.layout.persistentData.mariaDb
  await mkdir(databaseRoot, { recursive: true })
  await docker(['image', 'inspect', legacyImage]) // Fail locally; never pull a migration source image.
  await writeFile(path.join(databaseRoot, 'secrets.env'), [
    'MARIADB_ROOT_PASSWORD=historical-local-secret',
    'VHOSTRA_PMA_PASSWORD=historical-pma-secret',
    'VHOSTRA_PMA_BLOWFISH_SECRET=historical-blowfish-secret',
    '',
  ].join('\n'), { mode: 0o600 })

  // Seed a synthetic 11.8 datadir in the real prior-image layout. Only this
  // disposable MariaDB container mounts the source datadir for writing.
  const oldCompose = `name: ${scope}-database
services:
  mariadb:
    image: ${legacyImage}
    container_name: ${scope}-mariadb
    user: "0"
    entrypoint: ["/bin/bash"]
    command:
      - -lc
      - >-
        mkdir -p /run/mysqld; chown mysql:mysql /run/mysqld; if [ ! -d /var/lib/mysql/mysql ]; then mariadb-install-db --skip-test-db --user=mysql --datadir=/var/lib/mysql >/dev/null; fi; mariadbd --user=mysql --skip-networking --socket=/run/mysqld/mysqld.sock & socat TCP4-LISTEN:3306,bind=0.0.0.0,reuseaddr,fork,su=mysql UNIX-CONNECT:/run/mysqld/mysqld.sock & wait -n
    labels:
      com.vhostra.managed: "true"
      com.vhostra.purpose: mariadb
    volumes:
      - ${dataPath}:/var/lib/mysql
    networks: [database]
networks:
  database:
    name: ${scope}-database-network
    internal: true
    labels:
      com.vhostra.managed: "true"
      com.vhostra.purpose: database-network
`
  const oldComposePath = path.join(databaseRoot, 'compose.yml')
  await writeFile(oldComposePath, oldCompose, { mode: 0o600 })
  docker(['compose', '--project-name', `${scope}-database`, '--project-directory', databaseRoot,
    '--env-file', path.join(databaseRoot, 'secrets.env'), '--file', oldComposePath, 'up', '--detach', '--pull', 'never'])

  for (let attempt = 0; attempt < 40; attempt++) {
    try { docker(['exec', `${scope}-mariadb`, 'mariadb', '-uroot', '-e', 'SELECT 1']); break }
    catch { if (attempt === 39) throw new Error('Legacy MariaDB did not become ready.'); await new Promise(resolve => setTimeout(resolve, 1000)) }
  }
  docker(['exec', '-i', `${scope}-mariadb`, 'mariadb', '-uroot'], [
    'CREATE DATABASE legacy_probe;',
    'CREATE TABLE legacy_probe.identity(id INT);',
    'INSERT INTO legacy_probe.identity VALUES(42);',
    "CREATE USER 'legacy_local'@'localhost' IDENTIFIED BY 'isolated-legacy-secret';",
    'CREATE ROLE legacy_reader;',
    'GRANT SELECT ON legacy_probe.* TO legacy_reader;',
    "GRANT legacy_reader TO 'legacy_local'@'localhost';",
    "SET DEFAULT ROLE legacy_reader FOR 'legacy_local'@'localhost';",
    '',
  ].join('\n'))
  const before = docker(['exec', `${scope}-mariadb`, 'mariadb', '-uroot', '-N', '-e',
    "SELECT VERSION(); SHOW GRANTS FOR 'legacy_local'@'localhost'; SHOW GRANTS FOR legacy_reader; SELECT id FROM legacy_probe.identity;"])
  const sourceAccounts = await runtime.backupAccounts()
  const sourcePublic = sourceAccounts.find(account => account.user.toUpperCase() === 'PUBLIC')
  assert.ok(!sourcePublic || (sourcePublic.role && sourcePublic.create === ''),
    `MariaDB built-in PUBLIC role is preserved without attempting to recreate it (${JSON.stringify(sourceAccounts.map(({ user, host, role, create, grants }) => ({ user, host, role, hasCreate: Boolean(create), grantCount: grants.length })))})`)

  // Start the healthy web runtime while the isolated legacy database network
  // exists. Its verified snapshot is then the same migration prerequisite as
  // in the application flow.
  await runtime.start(false)

  await runtime.restart()
  const after = await sql("SHOW GRANTS FOR 'legacy_local'@'localhost'; SHOW GRANTS FOR legacy_reader; SELECT id FROM legacy_probe.identity;")
  assert.equal(after, before.split('\n').slice(1).join('\n'), 'users, roles, grants and data survive the cutover')
  assert.match(await readFile(oldComposePath, 'utf8'), /com\.vhostra\.database-os: "almalinux10"/)
  assert.ok((await readFile(path.join(databaseRoot, 'legacy-compose.yml'), 'utf8')).includes(legacyImage))
  const active = JSON.parse(await readFile(path.join(databaseRoot, 'active-data.json'), 'utf8'))
  const migrationState = JSON.parse(await readFile(path.join(databaseRoot, 'migration-state.json'), 'utf8'))
  assert.equal(migrationState.phase, 'committed', 'migration journal commits only after successful candidate promotion')
  const activeDataPath = path.resolve(store.layout.root, active.relativePath)
  assert.equal(activeDataPath, path.resolve(migrationState.newDataPath), 'active data pointer matches the committed migration journal')
  assert.notEqual(activeDataPath, dataPath, 'candidate restore must use a distinct data directory')
  assert.match(path.basename(activeDataPath), /^mariadb-alma10-/)
  await access(path.join(dataPath, 'mysql')) // The original raw datadir remains as recovery material.
  assert.equal(docker(['ps', '-a', '--filter', `name=^/${scope}-mariadb$`, '--format', '{{.Names}}']).trim(), `${scope}-mariadb`)
  assert.match(await readFile(path.join(databaseRoot, 'secrets.env'), 'utf8'), /historical-pma-secret/)

  const newContainer = JSON.parse(docker(['inspect', `${scope}-mariadb`]))[0]
  const newImage = JSON.parse(docker(['image', 'inspect', newContainer.Image]))[0]
  assert.equal(newImage.Config.Labels['com.vhostra.database-os'], 'almalinux10')
  assert.ok(newContainer.Mounts.some(mount => path.resolve(mount.Source) === activeDataPath && mount.Destination === '/var/lib/mysql'))

  // The promoted database also preserves localhost-only role authentication.
  docker(['exec', '-i', `${scope}-mariadb`, 'sh', '-c', 'umask 077; cat > /run/fixture-client.cnf'],
    '[client]\nuser=legacy_local\npassword=isolated-legacy-secret\nhost=127.0.0.1\nport=3306\n')
  assert.equal(docker(['exec', `${scope}-mariadb`, 'mariadb', '--defaults-extra-file=/run/fixture-client.cnf', '-N', '-e', 'SELECT id FROM legacy_probe.identity']), '42\n')
  console.log('PASS legacy MariaDB 11.8 datadir to AlmaLinux 10 cutover: distinct candidate data path, retained source data, users/roles/grants, and localhost authentication.')
  succeeded = true
} finally {
  await runtime.resetRuntime(false).catch(error => console.error('Scoped cleanup:', error.message))
  runtime.dispose()
  if (succeeded) await rm(profile, { recursive: true, force: true })
  else console.error(`Retained legacy fixture for diagnosis: ${profile}`)
  assert.deepEqual(unrelated(), originalContainers)
}
