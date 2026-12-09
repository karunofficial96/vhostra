import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { VhostraStore } from '../dist-electron/store.js'
import { DockerRuntimeController } from '../dist-electron/runtime.js'

test('MariaDB image uses pinned AlmaLinux 10 and signed official 11.8 RPMs on EL10', async () => {
  const dockerfile = await readFile('runtime-image/mariadb/Dockerfile', 'utf8')
  const dnf = await readFile('runtime-image/mariadb/dnf.conf', 'utf8')
  const entrypoint = await readFile('runtime-image/mariadb/entrypoint.sh', 'utf8')
  const clientConfig = await readFile('runtime-image/mariadb/zz-vhostra-client.cnf', 'utf8')
  assert.match(dockerfile, /FROM almalinux\/10-minimal:10\.3@sha256:/)
  assert.match(dockerfile, /archive\.mariadb\.org\/mariadb-%s\/yum\/rhel\/10\/\$basearch/)
  assert.match(dockerfile, /MariaDB-server-\$\{MARIADB_PACKAGE_VERSION\}/)
  assert.match(dockerfile, /MariaDB-client-\$\{MARIADB_PACKAGE_VERSION\}/)
  assert.match(dockerfile, /177F4010FE56CA3336300305F1656F24C74CD1D8/)
  assert.match(dockerfile, /gpgcheck=1/)
  assert.match(dockerfile, /sslverify=1/)
  assert.match(dockerfile, /find \/var\/lib\/mysql -mindepth 1/)
  assert.doesNotMatch(dockerfile, /apt-get|dpkg|curl .*\|.*bash/)
  assert.match(dnf, /fastestmirror=True/)
  assert.match(dnf, /max_parallel_downloads=10/)
  assert.match(dnf, /gpgcheck=True/)
  assert.match(entrypoint, /\.vhostra-almalinux10/)
  assert.match(entrypoint, /mariadb-install-db/)
  assert.match(dockerfile, /COPY zz-vhostra-client\.cnf \/etc\/my\.cnf\.d\/zz-vhostra-client\.cnf/)
  assert.match(clientConfig, /^\[client\]\nsocket=\/run\/mysqld\/mysqld\.sock\s*$/)
  assert.match(await readFile('electron/runtime.ts', 'utf8'), /"zz-vhostra-client\.cnf"\]\) identity\.update/)
})

test('Linux shared logs and certificates retain private modes with host-cleanable ownership', async () => {
  const runtimeSource = await readFile('electron/runtime.ts', 'utf8')
  const entrypoint = await readFile('runtime-image/entrypoint.sh', 'utf8')
  const pmaProvision = runtimeSource.slice(runtimeSource.indexOf('private async provisionPhpMyAdmin'), runtimeSource.indexOf('private async runDatabaseOperation'))
  assert.match(runtimeSource, /fs\.open\(file, "a", 0o660\)/)
  assert.doesNotMatch(runtimeSource, /fs\.chmod\(file, 0o666\)/)
  assert.match(runtimeSource, /group_add:/)
  assert.match(entrypoint, /chmod 0660 "\$logfile"/)
  assert.match(entrypoint, /chmod 2770 "\$directory"/)
  assert.match(entrypoint, /vhostra-localhost-vhost/)
  assert.ok(entrypoint.includes("sed -Ei 's/^([[:space:]]*group[[:space:]]+)nobody([[:space:]]*)$/\\1vhostra-host\\2/'"))
  assert.match(entrypoint, /host log group was not configured/)
  assert.match(entrypoint, /chown -R "\$VHOSTRA_HOST_UID:\$VHOSTRA_HOST_GID" \/var\/www\/html\/phpmyadmin/)
  assert.match(entrypoint, /chown -R "\$VHOSTRA_HOST_UID:\$VHOSTRA_HOST_GID" \/etc\/vhostra\/certificates/)
  assert.match(pmaProvision, /REVOKE GRANT OPTION ON \*\.\* FROM 'vhostra_pma'/)
  assert.doesNotMatch(pmaProvision, /WITH GRANT OPTION/)
  assert.match(await readFile('package.json', 'utf8'), /"lint": "npm run typecheck"/)
})

test('MariaDB Compose uses Alma config path, private network, and a validated active data path', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-alma-db-layout-'))
  const store = new VhostraStore(path.join(root, 'profile'))
  const state = await store.getState()
  const runtime = new DockerRuntimeController(store.layout, () => store.getState())
  const active = path.join(store.layout.root, 'data', 'mariadb-alma10-0123456789abcdef')
  try {
    await mkdir(active, { recursive: true })
    await runtime.setDatabaseDataPath(active)
    await runtime.prepareDatabase(state)
    const compose = await readFile(path.join(store.layout.runtime.mariaDb, 'compose.yml'), 'utf8')
    assert.match(compose, /mariadb-alma10-0123456789abcdef:\/var\/lib\/mysql/)
    assert.match(compose, /\/etc\/my\.cnf\.d\/99-vhostra\.cnf:ro/)
    assert.match(compose, /database-os: "almalinux10"/)
    assert.match(compose, /internal: true/)
    assert.equal(runtime.databaseDataPath, active)
  } finally {
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('legacy Ubuntu MariaDB config remains intact while the AlmaLinux image pins its client socket', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-alma-db-legacy-client-socket-'))
  const store = new VhostraStore(path.join(root, 'profile'))
  const state = await store.getState()
  const runtime = new DockerRuntimeController(store.layout, () => store.getState())
  const legacyConfig = [
    '[mariadb]',
    'skip-name-resolve',
    'max_connections=50',
    'performance_schema=OFF',
    '',
  ].join('\n')
  try {
    await mkdir(store.layout.runtime.mariaDb, { recursive: true })
    await writeFile(path.join(store.layout.runtime.mariaDb, 'vhostra.cnf'), legacyConfig, { mode: 0o600 })
    await runtime.prepareDatabase(state)
    assert.equal(await readFile(path.join(store.layout.runtime.mariaDb, 'vhostra.cnf'), 'utf8'), legacyConfig,
      'pre-migration configuration is not rewritten')
    const imageConfig = await readFile('runtime-image/mariadb/zz-vhostra-client.cnf', 'utf8')
    assert.match(imageConfig, /^\[client\]\nsocket=\/run\/mysqld\/mysqld\.sock\s*$/)
    assert.match(await readFile(path.join(store.layout.runtime.mariaDb, 'image', 'Dockerfile'), 'utf8'),
      /COPY zz-vhostra-client\.cnf \/etc\/my\.cnf\.d\/zz-vhostra-client\.cnf/)
  } finally {
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('MariaDB active data path rejects paths outside managed storage', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-alma-db-path-'))
  const store = new VhostraStore(path.join(root, 'profile'))
  const runtime = new DockerRuntimeController(store.layout, () => store.getState())
  try {
    await assert.rejects(runtime.setDatabaseDataPath(path.join(root, 'outside')), /inside Vhostra managed storage/)
  } finally {
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('database cutover freezes source writes through the final dump and recovers interrupted freezes', async () => {
  const source = await readFile('electron/runtime.ts', 'utf8')
  const freeze = source.indexOf('await this.freezeDatabaseForMigration(databaseWasRunning)')
  const dump = source.indexOf('const databaseIntegrity = await this.createConsistentDatabaseDump(databaseDump)')
  const stop = source.indexOf('await this.databaseCompose(["stop", "mariadb"]);', dump)
  const candidate = source.indexOf('await candidate.startDatabase()', dump)
  const promote = source.indexOf('await this.promoteAlmaDatabase(', candidate)
  assert.ok(freeze >= 0 && freeze < dump)
  assert.ok(dump < stop && stop < candidate && candidate < promote)
  assert.match(source, /migration-freeze\.json/)
  assert.match(source, /await this\.restoreDatabaseMigrationFreeze\(\)/)
  assert.match(source, /SET GLOBAL read_only=ON/)
  assert.match(source, /--lock-all-tables/)
})

test('MariaDB write freeze records prior settings privately and committed cutovers discard the recovery marker', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-alma-db-freeze-'))
  const store = new VhostraStore(path.join(root, 'profile'))
  const runtime = new DockerRuntimeController(store.layout, () => store.getState())
  const calls = []
  runtime.databaseCompose = async args => {
    calls.push(args)
    return args.includes('SELECT @@GLOBAL.read_only, @@GLOBAL.event_scheduler') ? '1\tON\n' : ''
  }
  const marker = path.join(store.layout.runtime.mariaDb, 'migration-freeze.json')
  try {
    await runtime.freezeDatabaseForMigration(true)
    const record = JSON.parse(await readFile(marker, 'utf8'))
    assert.equal(record.wasRunning, true)
    assert.equal(record.readOnly, true)
    assert.equal(record.eventScheduler, 'ON')
    assert.equal((await stat(marker)).mode & 0o777, 0o600)
    assert.match(calls.at(-1).at(-1), /event_scheduler=OFF; SET GLOBAL read_only=ON/)
    await mkdir(store.layout.runtime.mariaDb, { recursive: true })
    await writeFile(path.join(store.layout.runtime.mariaDb, 'migration-state.json'), JSON.stringify({ phase: 'committed' }))
    await runtime.restoreDatabaseMigrationFreeze()
    await assert.rejects(readFile(marker, 'utf8'), { code: 'ENOENT' })
  } finally {
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('interrupted pre-cutover recovery restores MariaDB settings and the original stopped state', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-alma-db-recover-freeze-'))
  const store = new VhostraStore(path.join(root, 'profile'))
  const runtime = new DockerRuntimeController(store.layout, () => store.getState())
  const dataPath = store.layout.persistentData.mariaDb
  const dbRoot = store.layout.runtime.mariaDb
  const calls = []
  try {
    await mkdir(dataPath, { recursive: true })
    await mkdir(dbRoot, { recursive: true })
    await writeFile(path.join(dbRoot, 'migration-freeze.json'), JSON.stringify({ owner: 'vhostra', phase: 'freezing', dataPath, wasRunning: false, readOnly: true, eventScheduler: 'ON' }))
    await writeFile(path.join(dbRoot, 'legacy-image.json'), JSON.stringify({ image: 'vhostra-mariadb:build-aaaaaaaaaaaaaaaaaaaaaaaa', id: `sha256:${'a'.repeat(64)}` }))
    await writeFile(path.join(dbRoot, 'legacy-compose.yml'), 'services: {}')
    runtime.docker = async args => {
      calls.push(args)
      if (args[0] === 'ps') return 'old-container'
      if (args[0] === 'inspect') return JSON.stringify([{ Id: 'old-container', Image: `sha256:${'a'.repeat(64)}`, State: { Running: false }, Mounts: [{ Type: 'bind', Source: dataPath, Destination: '/var/lib/mysql' }] }])
      return ''
    }
    await runtime.restoreDatabaseMigrationFreeze()
    assert.equal(calls.some(args => args[0] === 'start' && args[1] === 'old-container'), true)
    assert.equal(calls.some(args => args[0] === 'exec' && args.at(-1) === 'SET GLOBAL read_only=ON; SET GLOBAL event_scheduler=ON'), true)
    assert.equal(calls.some(args => args[0] === 'stop' && args.at(-1) === 'old-container'), true)
    await assert.rejects(readFile(path.join(dbRoot, 'migration-freeze.json'), 'utf8'), { code: 'ENOENT' })
  } finally {
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
