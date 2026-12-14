import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DockerRuntimeController } from '../dist-electron/runtime.js'
import { redactProgress } from '../dist-electron/progress.js'

const controller = () => new DockerRuntimeController({ runtime: { apache: '/nonexistent/runtime/apache' } }, async () => ({ settings: { ports: {} } }))
test('occupied ports require exact managed project, service and structured binding', async () => {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const runtime = controller()
  let labels = { 'com.vhostra.managed': 'true', 'com.docker.compose.project': 'vhostra', 'com.docker.compose.service': 'runtime', 'com.docker.compose.project.working_dir': '/nonexistent/runtime' }
  runtime.docker = async args => args[0] === 'ps' ? 'container-id\n' : JSON.stringify([{ Config: { Labels: labels }, NetworkSettings: { Ports: { '8088/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] } } }])
  try {
    assert.deepEqual(await runtime.portConflicts([port], true), [])
    assert.equal((await runtime.portConflicts([port], false)).length, 1)
    assert.equal((await runtime.checkPort(port)).owner, 'Vhostra')
    for (const key of Object.keys(labels)) {
      const original = labels[key]; labels[key] = 'unrelated'
      assert.equal((await runtime.portConflicts([port], true)).length, 1)
      labels[key] = original
    }
    labels['com.docker.compose.project'] = 'vhostra-candidate-arbitrary'
    assert.equal(await runtime.vhostraOwnsPort(port), false)
    runtime.docker = async () => { throw Error('Docker unavailable') }
    assert.equal(await runtime.vhostraOwnsPort(port), false)
  } finally { runtime.dispose(); await new Promise(resolve => server.close(resolve)) }
})

test('progress exists only during real operation, bounded and sanitized before subscription', async () => {
  const runtime = controller(); const observed = []
  runtime.subscribe(() => observed.push(runtime.current()))
  runtime.secrets.add('generated-value')
  let release
  const pending = runtime.runExclusive('starting', 'Preparing runtime', async () => {
    runtime.appendProgress('-----BEGIN PRIVATE KEY-----')
    runtime.appendProgress('private-block-fragment')
    runtime.appendProgress('-----END PRIVATE KEY-----')
    runtime.appendProgress('MARIADB_ROOT_PASSWORD=generated-value\nAuthorization: Bearer sensitive\n✓ Ready')
    for (let index = 0; index < 400; index++) runtime.appendProgress(`stage ${index}`)
    await new Promise(resolve => { release = resolve })
    runtime.set({ state: 'running', message: 'Runtime ready', services: ['runtime'] })
  })
  while (!release) await new Promise(resolve => setImmediate(resolve))
  assert.equal(runtime.current().progress.lines.length, 300)
  assert.doesNotMatch(JSON.stringify(observed), /generated-value|Bearer sensitive|private-block-fragment/)
  release(); await pending; await runtime.operation
  assert.equal(runtime.current().progress, undefined)
  assert.equal(runtime.current().state, 'running')
  await assert.rejects(runtime.runExclusive('starting', 'Checking', async () => { throw Error('password=private') }))
  await runtime.operation
  assert.equal(runtime.current().progress, undefined)
  assert.doesNotMatch(runtime.current().message, /private/)
  runtime.dispose()
})

test('redaction covers credentials, headers, URLs and private material', () => {
  const redacted = redactProgress('--password=secret token="abc def"\nAuthorization: Basic abc\nhttps://user:pw@host\n-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\nraw-secret', ['raw-secret'])
  assert.doesNotMatch(redacted, /secret|abc|user:pw|\nkey\n|raw-secret/)
})

test('running PHP catalog reports actual state rather than saved selections', async () => {
  const http = await import('node:http')
  const server = http.createServer((request, response) => { response.writeHead(200); response.end(request.url === '/vhostra-extension-state.php' ? JSON.stringify(['Zend OPcache', 'mysqli', 'pdo_mysql', 'ionCube Loader']) : 'opcache:0\n') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const state = { settings: { selectedPhpVersion: '8.3', ports: { http: server.address().port }, php: { extensions: ['apcu'], disabledExtensions: [], opcacheEnabled: true }, optionalServices: { redis: false, memcached: false } } }
  const runtime = new DockerRuntimeController({ runtime: { apache: '/nonexistent/runtime/apache' } }, async () => state)
  runtime.snapshot = { state: 'running', message: 'running', services: ['runtime'], updatedAt: '' }
  runtime.availablePhpPackages = async () => ['apcu', 'redis', 'memcached', 'opcache']
  runtime.installedPhpPackages = async () => ['opcache', 'redis', 'memcached']
  runtime.installedCliPhpPackages = async () => ['opcache', 'redis', 'memcached']
  runtime.probeSiteCliExtensions = async () => ['Zend OPcache', 'mysqli', 'pdo_mysql']
  try {
    const catalog = await runtime.listPhpExtensions()
    const apcu = catalog.find(item => item.id === 'apcu')
    assert.equal(apcu.installed, false); assert.equal(apcu.enabled, false); assert.equal(apcu.requested, true); assert.equal(apcu.pending, true)
    const opcache = catalog.find(item => item.id === 'opcache')
    assert.equal(opcache.installed, true); assert.equal(opcache.enabled, false)
    assert.equal(catalog.find(item => item.id === 'redis').category, 'dependency-managed')
    assert.equal(catalog.find(item => item.id === 'redis').removable, false, 'Redis stays dependency-managed while its service is disabled')
    assert.equal(catalog.find(item => item.id === 'memcached').removable, false, 'Memcached stays dependency-managed while its service is disabled')
    assert.equal(catalog.find(item => item.id === 'mysql').required, true)
    assert.equal(catalog.find(item => item.id === 'mysql').enabled, true)
    assert.equal(catalog.find(item => item.id === 'pdo-mysql').required, true)
    assert.equal(catalog.find(item => item.id === 'pdo-mysql').enabled, true)
    assert.equal(catalog.some(item => item.id === 'pdo_mysql'), false)
    assert.equal(catalog.find(item => item.id === 'ioncube').enabled, false)
  } finally { runtime.dispose(); await new Promise(resolve => server.close(resolve)) }
})

test('PHP extension desired state is persisted before image reconciliation and restored after validation failure', async () => {
  const original = { schemaVersion: 1, selectedPhpVersion: '8.4', selectedWebServer: 'openlitespeed', optionalServices: { redis: false, memcached: false }, php: { extensions: [], disabledExtensions: [], opcacheEnabled: true, cwebpEnabled: true } }
  let settings = original
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-extension-rollback-'))
  const runtime = new DockerRuntimeController({ runtime: { apache: path.join(root, 'runtime', 'apache') }, backups: path.join(root, 'backups') }, async () => ({ settings }))
  await mkdir(path.join(root, 'runtime'), { recursive: true }); await writeFile(path.join(root, 'runtime', 'healthy-state.json'), '{}')
  runtime.snapshot = { state: 'running', message: 'running', services: ['runtime'], updatedAt: '' }
  runtime.availablePhpPackages = async () => ['apcu']
  runtime.listPhpExtensions = async () => [{ id: 'apcu', pending: false, webInstalled: false, cliInstalled: false, webEnabled: false, cliEnabled: false }]
  runtime.restart = async (_preserveStopped, lockHeld, wasRunning) => { assert.equal(lockHeld, true); assert.equal(wasRunning, true); assert.deepEqual(settings.php.extensions, ['apcu']); throw new Error('candidate CLI validation failed') }
  const writes = []
  try {
    await assert.rejects(runtime.managePhpExtension('apcu', 'install', async next => { writes.push(next); settings = { ...settings, ...next } }), /candidate CLI validation failed/)
    assert.deepEqual(writes.map(value => value.php.extensions), [['apcu'], []])
    assert.deepEqual(settings.php.extensions, [])
  } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('PHP extension no-op avoids runtime replacement when web and CLI already satisfy desired state', async () => {
  const settings = { selectedPhpVersion: '8.4', selectedWebServer: 'openlitespeed', optionalServices: { redis: false, memcached: false }, php: { extensions: ['apcu'], disabledExtensions: [], opcacheEnabled: true, cwebpEnabled: true } }
  const runtime = new DockerRuntimeController({ runtime: { apache: '/nonexistent/runtime/apache' }, backups: '/tmp/vhostra-test-no-backup' }, async () => ({ settings }))
  runtime.snapshot = { state: 'running', message: 'running', services: ['runtime'], updatedAt: '' }
  runtime.availablePhpPackages = async () => ['apcu']
  runtime.listPhpExtensions = async () => [{ id: 'apcu', pending: false, webInstalled: true, cliInstalled: true, webEnabled: true, cliEnabled: true }]
  runtime.restart = async () => { throw new Error('unnecessary restart') }
  try {
    const rows = await runtime.managePhpExtension('apcu', 'install', async () => { throw new Error('unchanged settings must not be rewritten') })
    assert.equal(rows[0].id, 'apcu')
  } finally { runtime.dispose() }
})

test('PHP extension removal is blocked when an installed runtime package depends on it', async () => {
  const settings = { selectedPhpVersion: '8.3', selectedWebServer: 'openlitespeed', optionalServices: { redis: false, memcached: false }, php: { extensions: ['xml'], disabledExtensions: [], opcacheEnabled: true, cwebpEnabled: true } }
  let persisted = 0
  const runtime = new DockerRuntimeController({ runtime: { apache: '/nonexistent/runtime/apache' } }, async () => ({ settings }))
  runtime.snapshot = { state: 'running', message: 'running', services: ['runtime'], updatedAt: '' }
  runtime.availablePhpPackages = async () => ['xml']
  runtime.compose = async () => 'xml\n'
  try {
    await assert.rejects(runtime.managePhpExtension('xml', 'remove', async () => { persisted += 1 }), /installed runtime package depends on it/)
    assert.equal(persisted, 0, 'protected package removal never changes desired settings')
    assert.deepEqual(settings.php.extensions, ['xml'])
    assert.equal(runtime.snapshot.state, 'running', 'a rejected removal does not mark the healthy runtime as failed')
  } finally { runtime.dispose() }
})

test('loaded PHP modules count as installed even when RPM inventory omits package names', async () => {
  const http = await import('node:http')
  const server = http.createServer((request, response) => {
    response.writeHead(200)
    response.end(request.url === '/vhostra-extension-state.php' ? JSON.stringify(['apcu', 'dom', 'xml', 'xmlwriter', 'xmlreader', 'SimpleXML', 'libxml']) : '')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const state = { settings: { selectedPhpVersion: '8.4', ports: { http: server.address().port }, php: { extensions: ['apcu', 'xml'], disabledExtensions: [], opcacheEnabled: true }, optionalServices: { redis: false, memcached: false } } }
  const runtime = new DockerRuntimeController({ runtime: { apache: '/nonexistent/runtime/apache' } }, async () => state)
  runtime.snapshot = { state: 'running', message: 'running', services: ['runtime'], updatedAt: '' }
  runtime.availablePhpPackages = async () => ['apcu', 'xml']
  runtime.installedPhpPackages = async () => []
  runtime.installedCliPhpPackages = async () => []
  runtime.probeSiteCliExtensions = async () => ['apcu', 'dom', 'xml', 'xmlwriter', 'xmlreader', 'SimpleXML', 'libxml']
  try {
    const catalog = await runtime.listPhpExtensions()
    for (const id of ['apcu', 'dom', 'xml', 'xmlwriter', 'xmlreader', 'simplexml']) {
      const row = catalog.find(item => item.id === id)
      assert.equal(row?.webInstalled, true, `${id} web module is effective installation evidence`)
      assert.equal(row?.cliInstalled, true, `${id} Site CLI module is effective installation evidence`)
      assert.equal(row?.installed, true, `${id} is not reported unavailable when loaded in both SAPIs`)
      assert.equal(row?.enabled, true)
    }
  } finally { runtime.dispose(); await new Promise(resolve => server.close(resolve)) }
})

test('the XML package candidate requires every bundled DOM/XML module in Site CLI', async () => {
  const runtime = new DockerRuntimeController({ runtime: { apache: '/nonexistent/runtime/apache' } }, async () => ({}))
  runtime.imageName = 'vhostra-runtime:build-000000000000000000000000'
  runtime.probeSiteCliExtensions = async () => ['dom', 'xml', 'xmlwriter', 'xmlreader', 'SimpleXML', 'libxml']
  const state = { settings: { selectedPhpVersion: '8.4', php: { extensions: ['xml'], disabledExtensions: [] } } }
  try {
    await runtime.verifySiteCliExtensions(state)
    runtime.probeSiteCliExtensions = async () => ['libxml']
    await runtime.verifySiteCliExtensions({ settings: { selectedPhpVersion: '8.4', php: { extensions: [], disabledExtensions: ['xml'] } } })
    runtime.probeSiteCliExtensions = async () => ['dom', 'xml', 'xmlreader', 'SimpleXML', 'libxml']
    await assert.rejects(runtime.verifySiteCliExtensions(state), /not available through the fresh Site CLI container/)
  } finally { runtime.dispose() }
})
