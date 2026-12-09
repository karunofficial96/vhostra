import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const harness = await readFile(new URL('./add-site.electron.mjs', import.meta.url), 'utf8')

test('Electron GUI harness does not suspend main-entry evaluation before app readiness', () => {
  const ready = harness.indexOf('app.whenReady().then(')
  assert.notEqual(ready, -1, 'readiness continuation is registered')
  assert.doesNotMatch(harness.slice(0, ready), /^\s*await\b/m, 'Electron entry module must finish evaluating before asynchronous setup')
})

test('Electron GUI harness bounds bootstrap, renderer, Docker, and browser stages', () => {
  for (const stage of ['Electron readiness timed out', 'Vhostra window creation', 'renderer JavaScript or IPC response', 'isolated Docker runtime startup', 'Chromium local website navigation']) {
    assert.ok(harness.includes(stage), `missing bounded diagnostic stage: ${stage}`)
  }
})

test('Electron GUI harness reports renderer failures and cleans temporary test data', () => {
  assert.ok(harness.includes("contents.on('did-fail-load'"))
  assert.ok(harness.includes("contents.on('render-process-gone'"))
  assert.ok(harness.includes("process.on('unhandledRejection'"))
  assert.ok(harness.includes("process.on('uncaughtException'"))
  assert.match(harness, /Promise\.all\(\[rm\(profile, \{ recursive: true, force: true, maxRetries: 20/)
})
