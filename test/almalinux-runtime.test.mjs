import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { VhostraStore } from '../dist-electron/store.js'
import { DockerRuntimeController } from '../dist-electron/runtime.js'

test('AlmaLinux runtime pins trusted DNF repositories and the signed Remi Redis stream', async () => {
  const dockerfile = await readFile('runtime-image/Dockerfile', 'utf8')
  const entrypoint = await readFile('runtime-image/entrypoint.sh', 'utf8')
  const webServer = await readFile('runtime-image/web-server.sh', 'utf8')
  const dnf = await readFile('runtime-image/dnf.conf', 'utf8')
  assert.match(dockerfile, /^FROM almalinux\/10-minimal:10\.3@sha256:/m)
  assert.match(dockerfile, /dnf\.module\.switch-to|dnf module switch-to/)
  assert.match(dockerfile, /redis:remi-8\.0\/common/)
  assert.match(dockerfile, /redis-8\.0\.6-1\.module_redis\.8\.0\.el10\.remi/)
  assert.match(dockerfile, /libatomic/)
  assert.match(entrypoint, /extProcessor path follows the selected PHP package|VHOSTRA_LSPHP_VERSION[^\n]*OpenLiteSpeed|lsphp\$\{VHOSTRA_LSPHP_VERSION\}\/bin\/lsphp/)
  assert.match(webServer, /rm -f \/etc\/httpd\/conf\.d\/ssl\.conf/)
  assert.match(dockerfile, /gpgcheck=1/)
  assert.match(entrypoint, /opcache\.enable/)
  assert.match(dockerfile, /repoquery --available --qf '%\{name\}'.*head -n 1/)
  assert.match(dockerfile, /zip\) lsphp_package=.*-zip.*fpm_package=.*-pecl-zip/)
  assert.doesNotMatch(dockerfile, /if dnf repoquery --available[^\n]+>\/dev\/null/)
  assert.match(dnf, /^fastestmirror=True$/m)
  assert.match(dnf, /^max_parallel_downloads=10$/m)
  assert.match(dnf, /^gpgcheck=True$/m)
  assert.doesNotMatch(await readFile('electron/runtime.ts', 'utf8'), /apt-get|dpkg-query|phpenmod|phpdismod/)
})

test('x86-64-v3 preflight accepts a v3 CPU and blocks x86-64-v2 before migration', async () => {
  const runtime = new DockerRuntimeController({ runtime: { apache: '/tmp/vhostra-alma-test' } }, async () => ({}))
  try {
    runtime.docker = async () => 'avx avx2 bmi1 bmi2 fma lzcnt movbe popcnt sse4_1 sse4_2'
    await runtime.requireX86V3()
    runtime.docker = async () => 'avx sse4_1 sse4_2 popcnt'
    await assert.rejects(runtime.requireX86V3(), /x86-64-v3.*existing runtime was left unchanged/)
  } finally { runtime.dispose() }
})

test('Redis migration copies persistence data and retains authentication while remapping its directory', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-alma-redis-'))
  const redis = path.join(root, 'runtime', 'redis')
  const runtime = new DockerRuntimeController({ runtime: { redis } }, async () => ({}))
  const calls = []
  try {
    await mkdir(redis, { recursive: true })
    await writeFile(path.join(redis, 'redis.conf'), 'requirepass local-secret\nappendonly yes\ndir /srv/redis-data\n')
    runtime.compose = async () => 'stopped-runtime-id\n'
    runtime.docker = async args => { calls.push(args); await mkdir(path.join(redis, 'data'), { recursive: true }); return '' }
    await runtime.preserveRedisDataForMigration()
    assert.deepEqual(calls, [['cp', 'stopped-runtime-id:/srv/redis-data/.', path.join(redis, 'data')]])
    const originalConfig = 'requirepass local-secret\nappendonly yes\ndir /srv/redis-data\n'
    assert.equal(await readFile(path.join(redis, 'redis.conf'), 'utf8'), originalConfig)
    const candidateConfig = path.join(root, 'candidate-redis.conf')
    await writeFile(candidateConfig, originalConfig)
    await runtime.remapRedisDataDirectory(candidateConfig)
    assert.equal(await readFile(candidateConfig, 'utf8'), 'requirepass local-secret\nappendonly yes\ndir /var/lib/redis\n')
  } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('Redis migration stops on an unmappable relative persistence directory', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-alma-redis-'))
  const redis = path.join(root, 'runtime', 'redis')
  const runtime = new DockerRuntimeController({ runtime: { redis } }, async () => ({}))
  try {
    await mkdir(redis, { recursive: true })
    await writeFile(path.join(redis, 'redis.conf'), 'appendonly yes\ndir ./cache\n')
    runtime.compose = async () => 'stopped-runtime-id\n'
    runtime.docker = async () => assert.fail('Docker data copy must not run when the data path is ambiguous')
    await assert.rejects(runtime.preserveRedisDataForMigration(), /relative persistence directory/)
  } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('candidate and primary database compose projects use separate networks and data paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-alma-network-'))
  const candidateRoot = path.join(root, 'candidate-profile')
  const primaryStore = new VhostraStore(path.join(root, 'primary-profile'))
  const candidateStore = new VhostraStore(candidateRoot)
  await Promise.all([primaryStore, candidateStore].map(store => mkdir(path.join(store.layout.sites, 'localhost', 'public'), { recursive: true })))
  const state = await primaryStore.getState()
  const primary = new DockerRuntimeController(primaryStore.layout, () => primaryStore.getState(), undefined, 'vhostra-alma-primary')
  const candidate = new DockerRuntimeController(candidateStore.layout, async () => state, undefined, 'vhostra-alma-candidate')
  try {
    await primary.generate(state)
    await candidate.generate(state)
    const primaryRuntime = await readFile(path.join(primaryStore.layout.runtime.apache, '..', 'compose.yml'), 'utf8')
    const candidateRuntime = await readFile(path.join(candidateStore.layout.runtime.apache, '..', 'compose.yml'), 'utf8')
    const primaryDatabase = await readFile(path.join(primaryStore.layout.runtime.mariaDb, 'compose.yml'), 'utf8')
    const candidateDatabase = await readFile(path.join(candidateStore.layout.runtime.mariaDb, 'compose.yml'), 'utf8')
    assert.match(primaryRuntime, /name: "vhostra-alma-primary-database-network"/)
    assert.match(candidateRuntime, /name: "vhostra-alma-candidate-database-network"/)
    assert.match(primaryDatabase, /primary-profile\/Vhostra\/data\/mariadb:\/var\/lib\/mysql/)
    assert.match(candidateDatabase, /candidate-profile\/Vhostra\/data\/mariadb:\/var\/lib\/mysql/)
    assert.notEqual(primary.databaseNetwork, candidate.databaseNetwork)
  } finally {
    primary.dispose(); candidate.dispose(); await rm(root, { recursive: true, force: true })
  }
})
