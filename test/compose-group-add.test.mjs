import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseError } from '../dist-electron/errors.js'
import { VhostraStore } from '../dist-electron/store.js'
import { DockerRuntimeController } from '../dist-electron/runtime.js'

const invalidComposeError = "1 error(s) decoding:\n\n* 'group_add[0]' expected type 'string', got unconvertible type 'int', value: '20'"

test('regenerates legacy and new Compose files with string supplementary group IDs on macOS, Linux, and Windows', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-compose-group-add-'))
  const store = new VhostraStore(path.join(root, 'profile'))
  const state = await store.getState()
  const runtime = new DockerRuntimeController(store.layout, () => store.getState())
  const composeFile = path.join(path.dirname(store.layout.runtime.apache), 'compose.yml')
  const scenarios = [
    { platform: 'macOS', identity: { uid: 501, gid: 20, remap: true }, group: '20' },
    { platform: 'Linux', identity: { uid: 1000, gid: 1000, remap: true }, group: '1000' },
    { platform: 'Windows', identity: { uid: 0, gid: 0, remap: false }, group: '0' },
  ]
  try {
    await mkdir(path.dirname(composeFile), { recursive: true })
    for (const { platform, identity, group } of scenarios) {
      // Model the generated 1.1.6 configuration already present in an upgraded profile.
      await writeFile(composeFile, `services:\n  runtime:\n    group_add:\n      - ${group}\n`)
      await runtime.generate(state, identity)
      const compose = await readFile(composeFile, 'utf8')
      assert.match(compose, new RegExp(`group_add:\\n      - "${group}"`), `${platform} GID must be a YAML string`)
      assert.match(compose, new RegExp(`VHOSTRA_HOST_GID: ${group}`), `${platform} ownership GID must remain unchanged`)
      assert.match(compose, new RegExp(`VHOSTRA_REMAP_HOST_OWNERSHIP: ${identity.remap}`), `${platform} ownership strategy must remain unchanged`)
    }
    assert.equal(await readFile(composeFile, 'utf8').then(value => value.includes('expected type')), false)
    assert.equal(await readFile(path.join(store.layout.runtime.mariaDb, 'migration-state.json'), 'utf8').then(() => true, () => false), false,
      'Compose regeneration must not start an AlmaLinux migration')
  } finally {
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('runtime status separates invalid Compose configuration from a stopped Docker daemon', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-compose-status-'))
  const store = new VhostraStore(path.join(root, 'profile'))
  const runtime = new DockerRuntimeController(store.layout, () => store.getState())
  const composeFile = path.join(path.dirname(store.layout.runtime.apache), 'compose.yml')
  try {
    await mkdir(path.dirname(composeFile), { recursive: true })
    await writeFile(composeFile, 'services: {}\n')
    runtime.checkPrerequisite = async () => { runtime.dockerCheck = { state: 'ready' }; return runtime.dockerCheck }
    runtime.checkOptionalHttpsPort = async () => {}
    runtime.compose = async () => { throw new Error(invalidComposeError) }
    const invalid = await runtime.refresh()
    assert.equal(invalid.state, 'error')
    assert.match(invalid.message, /Docker Compose configuration is invalid/)
    assert.doesNotMatch(invalid.message, /Docker is unavailable/)
    assert.equal(parseError(invalid.message).title, 'Docker Compose configuration is invalid.')

    runtime.compose = async () => { throw new Error("Cannot connect to the Docker daemon at unix:///tmp/docker.sock. Is the docker daemon running?") }
    const unavailable = await runtime.refresh()
    assert.equal(unavailable.state, 'unavailable')
    assert.match(unavailable.message, /Docker daemon is unavailable/)
    assert.equal(parseError(unavailable.message).title, 'Docker daemon is unavailable.')
  } finally {
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
