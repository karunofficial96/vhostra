// Full Electron UI/IPC/runtime acceptance. Uses a temporary profile and a
// unique Compose scope; it never targets the user's installed Vhostra project.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, realpath, rm, writeFile, stat } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { redactProgress } from '../dist-electron/progress.js'

const { app, BrowserWindow } = createRequire(import.meta.url)('electron')

// Electron's main entry must finish evaluating before its ready event can be
// dispatched. Keep bootstrap synchronous and start all async setup afterwards.
const profile = mkdtempSync(path.join(os.tmpdir(), 'vhostra-add-site-profile-'))
const projects = mkdtempSync(path.join(os.tmpdir(), 'vhostra-add-site-projects-'))
const scope = `vhostra-add-site-${process.pid}`
process.env.VHOSTRA_TEST_SCOPE = scope
app.setName('Vhostra Add Site E2E')
app.setPath('userData', profile)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const withTimeout = async (stage, promise, timeoutMs) => {
  let timer
  try {
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${stage} timed out after ${timeoutMs}ms`)), timeoutMs) })])
  } finally { clearTimeout(timer) }
}
const progress = message => process.stdout.write(`[gui-e2e] ${message}\n`)
const availablePort = () => new Promise((resolve, reject) => {
  const server = net.createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)) })
})
const dockerState = () => {
  const ids = execFileSync('docker', ['ps', '-aq'], { encoding: 'utf8', timeout: 15000 }).trim().split('\n').filter(Boolean)
  if (!ids.length) return []
  return execFileSync('docker', ['inspect', '--format', '{{.Id}}\t{{.Name}}\t{{.State.Status}}\t{{.State.StartedAt}}', ...ids], { encoding: 'utf8', timeout: 15000 }).trim().split('\n').filter(Boolean).map(line => line.split('\t')).filter(([, name]) => !name.replace(/^\//, '').startsWith(`${scope}-`)).sort(([a], [b]) => a.localeCompare(b))
}
const scopedDockerDiagnostics = () => {
  const ids = execFileSync('docker', ['ps', '-aq'], { encoding: 'utf8', timeout: 15000 }).trim().split('\n').filter(Boolean)
  if (!ids.length) return []
  const rows = JSON.parse(execFileSync('docker', ['inspect', ...ids], { encoding: 'utf8', timeout: 15000 }))
  return rows.filter(row => {
    const project = row.Config?.Labels?.['com.docker.compose.project'] || ''
    return project === scope || project === `${scope}-database` || project.startsWith(`${scope}-candidate-`)
  }).map(row => ({
    project: row.Config?.Labels?.['com.docker.compose.project'],
    service: row.Config?.Labels?.['com.docker.compose.service'],
    image: row.Config?.Image,
    status: row.State?.Status,
    exitCode: row.State?.ExitCode,
    oomKilled: row.State?.OOMKilled,
    startedAt: row.State?.StartedAt,
    finishedAt: row.State?.FinishedAt,
    health: row.State?.Health?.Status,
    ports: row.NetworkSettings?.Ports,
  }))
}
const safeHarnessDiagnostic = value => redactProgress(String(value ?? ''))
  .replaceAll(profile, '[isolated-profile]')
  .replaceAll(projects, '[isolated-sites]')
  .replace(/\/(?:Users|home)\/[^/\s:]+/g, '[user-home]')
  .replace(/\/(?:private\/)?tmp\/[^\s:]+/g, '[temporary-path]')
  .slice(0, 2000)
const fetchSite = (port, hostname, scheme = 'http') => new Promise((resolve, reject) => {
  const transport = scheme === 'https' ? https : http
  const request = transport.get({ hostname: '127.0.0.1', port, path: '/', headers: { Host: hostname }, ...(scheme === 'https' ? { rejectUnauthorized: false } : {}) }, response => {
    let body = ''; response.setEncoding('utf8'); response.on('data', chunk => { body += chunk }); response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }))
  })
  request.setTimeout(10000, () => request.destroy(new Error(`Timed out requesting ${hostname}`)))
  request.once('error', reject)
})

let initialContainers = []
let store, runtime, mainWindow, browserWindow, passed = false
let runtimeUnsubscribe = () => {}
let progressId, progressTotal = 0
const runtimeDiagnosticLines = []
app.on('will-finish-launching', () => progress('Electron will finish launching'))
app.on('ready', () => progress('Electron ready event'))
process.on('unhandledRejection', error => { console.error('[gui-e2e] unhandled rejection', error); app.exit(1) })
process.on('uncaughtException', error => { console.error('[gui-e2e] uncaught exception', error); app.exit(1) })
app.on('web-contents-created', (_event, contents) => {
  contents.on('did-fail-load', (_loadEvent, code, description, url, isMainFrame) => progress(`renderer load failed (mainFrame=${isMainFrame}, code=${code}, description=${description}, url=${url})`))
  contents.on('render-process-gone', (_goneEvent, details) => progress(`renderer process exited (reason=${details.reason}, code=${details.exitCode})`))
  contents.on('unresponsive', () => progress('renderer became unresponsive'))
  contents.on('console-message', (_consoleEvent, details) => { if (details.level >= 2) progress(`renderer console error (line=${details.lineNumber}, source=${details.sourceId}): ${details.message}`) })
})
progress(`starting isolated Electron profile (ready=${app.isReady()})`)
const readyDeadline = setTimeout(async () => {
  progress(`Electron readiness timed out (ready=${app.isReady()}; DBUS_SESSION_BUS_ADDRESS=${Boolean(process.env.DBUS_SESSION_BUS_ADDRESS)}; DISPLAY=${process.env.DISPLAY || 'unset'})`)
  void Promise.all([rm(profile, { recursive: true, force: true }), rm(projects, { recursive: true, force: true })]).finally(() => app.exit(1))
}, 30_000)
app.whenReady().then(async () => {
  clearTimeout(readyDeadline)
  progress('Electron ready; initializing isolated profile and runtime fixtures')
  const deadline = setTimeout(() => { progress('GUI acceptance exceeded its 12-minute overall safety limit'); app.exit(1) }, 12 * 60_000)
  try {
    initialContainers = dockerState()
    progress('loading isolated store')
    const { VhostraStore } = await import('../dist-electron/store.js')
    store = new VhostraStore(profile, path.resolve('dist-welcome'))
    let state = await store.getState()
    await store.saveOnboarding({ ...await store.getOnboarding(), completed: true, themeSaved: true, theme: 'light' })
    const ports = {}
    for (const service of ['http', 'https', 'phpMyAdmin', 'mariadb', 'redis', 'memcached']) ports[service] = await availablePort()
    await store.saveSettings({ ...state.settings, selectedWebServer: 'openlitespeed', ports, startup: { ...state.settings.startup, serviceStartMode: 'manual', launchAtLogin: false } })
    const fixtureHosts = path.join(profile, 'hosts-fixture')
    await writeFile(fixtureHosts, '127.0.0.1 localhost\n')

    const roots = {}
    for (const [key, body] of [['bare', 'bare-domain-ok'], ['http', 'explicit-http-ok'], ['https', 'explicit-https-ok'], ['upper', 'normalized-uppercase-ok']]) {
      roots[key] = path.join(projects, key)
      await mkdir(roots[key])
      await writeFile(path.join(roots[key], 'index.html'), body)
    }
    roots.wp = path.join(projects, 'wordpress')
    await mkdir(path.join(roots.wp, 'wp-includes'), { recursive: true })
    await writeFile(path.join(roots.wp, 'wp-includes', 'version.php'), '<?php $wp_version = "test";')
    await writeFile(path.join(roots.wp, 'index.php'), '<?php header("Content-Type: text/plain"); echo "wordpress-fixture-ok";')
    roots.laravel = path.join(projects, 'laravel')
    await mkdir(path.join(roots.laravel, 'public'), { recursive: true })
    await mkdir(path.join(roots.laravel, 'vendor'), { recursive: true })
    await writeFile(path.join(roots.laravel, 'artisan'), '#!/usr/bin/env php\n')
    await writeFile(path.join(roots.laravel, 'vendor', 'autoload.php'), '<?php // synthetic Laravel fixture\n')
    await writeFile(path.join(roots.laravel, 'public', 'index.php'), '<?php header("Content-Type: text/plain"); echo "laravel-fixture-ok";')

    progress('loading Vhostra Electron main process')
    await import('../dist-electron/main.js')
    const { applicationSession } = await import('../dist-electron/main.js')
    assert.equal(applicationSession().hasSingleInstanceLock, true, 'isolated Electron profile owns the application instance lock')
    progress('opening Vhostra window')
    if (!applicationSession().window) await withTimeout('Vhostra window creation', applicationSession().open(), 15000)
    for (let attempt = 0; attempt < 200 && !applicationSession().window; attempt++) await sleep(50)
    mainWindow = applicationSession().window
    runtime = applicationSession().runtime
    runtimeUnsubscribe = runtime.subscribe(() => {
      const progressSnapshot = runtime.current().progress
      if (!progressSnapshot) return
      if (progressId !== progressSnapshot.id) { progressId = progressSnapshot.id; progressTotal = 0 }
      const newCount = Math.max(0, progressSnapshot.total - progressTotal)
      const lines = progressSnapshot.lines.slice(Math.max(0, progressSnapshot.lines.length - newCount))
      progressTotal = progressSnapshot.total
      for (const line of lines) if (/candidate|apache|health|maria(?:db)?|compose|rollback|replacement|localhost/i.test(line)) {
        runtimeDiagnosticLines.push(safeHarnessDiagnostic(line))
        if (runtimeDiagnosticLines.length > 240) runtimeDiagnosticLines.shift()
      }
    })
    assert.ok(mainWindow, 'Vhostra Electron window opened in the isolated profile')
    progress('Vhostra window ready')
    Object.defineProperty(applicationSession().hosts, 'hostsPath', { value: fixtureHosts, configurable: true })
    Object.defineProperty(applicationSession().hosts, 'localFixture', { value: true, configurable: true })
    const evaluate = code => withTimeout('renderer JavaScript or IPC response', mainWindow.webContents.executeJavaScript(code), 15000).catch(error => { progress(`renderer or IPC request failed: ${error.message}`); throw error })
    const waitFor = async (expression, timeoutMs = 20000) => {
      const until = Date.now() + timeoutMs
      while (!await evaluate(expression)) { if (Date.now() > until) throw new Error(`Renderer condition timed out after ${timeoutMs}ms: ${expression}`); await sleep(80) }
    }
    const nav = name => evaluate(`(()=>{const button=[...document.querySelectorAll('nav button')].find(item=>item.textContent.trim()===${JSON.stringify(name)});if(!button)throw Error('Missing nav '+${JSON.stringify(name)});button.click()})()`)
    const click = label => evaluate(`(()=>{const button=[...document.querySelectorAll('button')].find(item=>item.textContent.trim()===${JSON.stringify(label)});if(!button)throw Error('Missing button '+${JSON.stringify(label)});button.click()})()`)
    const fillSiteForm = async ({ name, url, root }) => {
      if (!await evaluate("document.querySelector('form')?.textContent.includes('Save site') === true")) await click('Add site')
      await waitFor("document.querySelector('form')?.textContent.includes('Save site')")
      await evaluate(`(()=>{const form=document.querySelector('form');const fields=form.querySelectorAll('input');const set=(input,value)=>{const d=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');d.set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}))};set(fields[0],${JSON.stringify(name)});set(fields[1],${JSON.stringify(url)});set(fields[3],${JSON.stringify(root)})})()`)
      await click('Save site')
      await waitFor(`document.body.textContent.includes(${JSON.stringify(name)}) || document.querySelector('#sites-result [role=alert]')?.textContent`)
      if (!await evaluate(`document.querySelector('#sites-result [role=alert]')?.textContent`)) {
        await waitFor(`[...document.querySelectorAll('p')].some(item => item.textContent.trim() === ${JSON.stringify(name)})`)
        assert.equal(await evaluate(`document.querySelector('form')?.textContent.includes('Save site') === true`), false, 'successful Add Site closes its form')
      }
    }
    const submitSiteTwice = async ({ name, url, root }) => {
      await click('Add site')
      await waitFor("document.querySelector('form')?.textContent.includes('Save site')")
      await evaluate(`(()=>{const form=document.querySelector('form');const fields=form.querySelectorAll('input');const set=(input,value)=>{const d=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');d.set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}))};set(fields[0],${JSON.stringify(name)});set(fields[1],${JSON.stringify(url)});set(fields[3],${JSON.stringify(root)});form.requestSubmit();form.requestSubmit()})()`)
      await waitFor(`[...document.querySelectorAll('p')].some(item=>item.textContent.trim()===${JSON.stringify(name)})`)
      assert.equal(await evaluate("document.querySelector('form')?.textContent.includes('Save site') === true"), false, 'successful double-click submission closes the form')
    }
    await waitFor('document.body.textContent.includes("Dashboard")')
    await nav('Sites')
    await waitFor('document.body.textContent.includes("Sites")')

    await fillSiteForm({ name: 'Bare domain UI regression', url: 'testsite.test', root: roots.bare })
    state = await store.getState()
    const bare = state.sites.find(site => site.name === 'Bare domain UI regression')
    assert.equal(bare.url, 'http://testsite.test/')
    const bareHost = state.virtualHosts.find(host => host.id === bare.vhostId)
    assert.equal(bareHost.hostname, 'testsite.test')
    assert.equal((await readFile(fixtureHosts, 'utf8')).includes('testsite.test'), true, 'the real Add Site IPC path adds the normalized hostname to the isolated hosts file')

    await fillSiteForm({ name: 'Explicit HTTP', url: 'http://explicit-http.test', root: roots.http })
    await fillSiteForm({ name: 'Explicit HTTPS', url: 'https://explicit-https.test', root: roots.https })
    await fillSiteForm({ name: 'Uppercase and whitespace', url: '  UPPER.TEST  ', root: roots.upper })
    await fillSiteForm({ name: 'WordPress fixture', url: 'wordpress-e2e.test', root: roots.wp })
    await fillSiteForm({ name: 'Laravel fixture', url: 'laravel-e2e.test', root: roots.laravel })
    await submitSiteTwice({ name: 'Double submission fixture', url: 'double-submit-e2e.test', root: roots.http })
    assert.equal((await store.getState()).sites.filter(site => new URL(site.url).hostname === 'double-submit-e2e.test').length, 1, 'in-flight duplicate submission is ignored')
    progress('Add Site, duplicate, invalid and Dashboard assertions passed')

    const normalized = await store.getState()
    await nav('Dashboard')
    await waitFor(`document.body.textContent.includes(${JSON.stringify(`${normalized.sites.length} saved locally`)})`)
    await nav('Sites')
    await waitFor('document.body.textContent.includes("Host-side definitions")')
    const getSite = name => normalized.sites.find(site => site.name === name)
    assert.equal(getSite('Explicit HTTP').url, 'http://explicit-http.test/')
    assert.equal(getSite('Explicit HTTPS').url, 'https://explicit-https.test/')
    assert.equal(getSite('Uppercase and whitespace').url, 'http://upper.test/')
    assert.equal(normalized.virtualHosts.find(host => host.id === getSite('Explicit HTTPS').vhostId).https.enabled, true)
    assert.equal(normalized.sites.find(site => site.name === 'Laravel fixture').framework, 'laravel')
    assert.equal(normalized.virtualHosts.find(host => host.id === getSite('Laravel fixture').vhostId).runtimeDocumentRoot.endsWith('/public'), true)

    const beforeInvalid = normalized.sites.length
    await fillSiteForm({ name: 'Invalid domain', url: 'bad_domain.test', root: path.join(projects, 'missing-root') })
    await waitFor('document.querySelector("#sites-result [role=alert]")?.textContent.includes("valid domain name")')
    assert.equal((await store.getState()).sites.length, beforeInvalid, 'invalid domain was refused before any definition was written')
    const invalidRoot = await stat(path.join(projects, 'missing-root')).catch(() => null)
    assert.equal(invalidRoot, null, 'Vhostra did not create the invalid Site document root')

    await fillSiteForm({ name: 'Duplicate domain', url: 'HTTP://TESTSITE.TEST/', root: roots.http })
    await waitFor('document.querySelector("#sites-result [role=alert]")?.textContent.includes("already belongs")')
    assert.equal((await store.getState()).sites.filter(site => new URL(site.url).hostname === 'testsite.test').length, 1)

    const originalApply = runtime.applyConfiguration.bind(runtime)
    runtime.applyConfiguration = async () => { throw new Error('isolated injected configuration failure') }
    await fillSiteForm({ name: 'Recoverable runtime failure', url: 'recoverable-e2e.test', root: roots.http })
    await waitFor('document.body.textContent.includes("runtime configuration requires retry")')
    runtime.applyConfiguration = originalApply
    assert.ok((await store.getState()).sites.some(site => site.name === 'Recoverable runtime failure'), 'the valid saved definition remains available for Repair after a runtime reload failure')

    const beforeStart = JSON.stringify(await store.getState())
    progress('starting isolated disposable Docker runtime')
    try { await withTimeout('isolated Docker runtime startup', runtime.start(), 5 * 60_000) } catch (error) {
      const composeFile = path.join(profile, 'Vhostra', 'runtime', 'compose.yml')
      try { console.error('Disposable runtime startup logs:', execFileSync('docker', ['compose', '-p', scope, '-f', composeFile, 'logs', '--tail=80'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 }).replace(/((?:PASSWORD|SECRET|TOKEN)=)[^\s]+/gi, '$1[redacted]')) } catch (logError) { console.error('Could not read disposable runtime startup logs:', logError) }
      throw error
    }
    progress('disposable Docker runtime started')
    if (process.platform === 'linux') {
      const accessLog = await stat(path.join(store.layout.logs, 'sites', bare.vhostId, 'access.log'))
      const errorLog = await stat(path.join(store.layout.logs, 'sites', bare.vhostId, 'error.log'))
      const siteLogDirectory = await stat(path.join(store.layout.logs, 'sites', bare.vhostId))
      assert.equal(siteLogDirectory.gid, process.getgid(), 'Site log directory uses the host primary group')
      for (const [name, details] of [['access', accessLog], ['error', errorLog]]) {
        assert.equal(details.mode & 0o007, 0, `${name} log is not accessible to other local users`)
        assert.ok(details.mode & 0o020, `${name} log is group-writable for the PHP/web worker group`)
        assert.equal(details.gid, process.getgid(), `${name} log uses the host primary group`)
      }
      const certificateRoot = store.layout.certificates.directory
      const caKey = await stat(path.join(certificateRoot, 'current-ca', 'ca.key'))
      const caDirectory = await stat(await realpath(path.join(certificateRoot, 'current-ca')))
      assert.equal(caKey.mode & 0o077, 0, 'local CA private key remains private')
      assert.equal(caDirectory.mode & 0o077, 0, 'versioned local CA directory remains private')
      progress('native Linux log and CA ownership/mode assertions passed')
    }
    const probe = async (hostname, expected, scheme = 'http') => {
      const response = await fetchSite(scheme === 'https' ? ports.https : ports.http, hostname, scheme)
      assert.equal(response.status, 200, `${scheme} ${hostname}`)
      assert.equal(response.headers['x-vhostra-site'], normalized.virtualHosts.find(host => host.hostname === hostname)?.id ?? (await store.getState()).virtualHosts.find(host => host.hostname === hostname)?.id, `${hostname} is routed to its Vhostra virtual host`)
      assert.match(response.body, new RegExp(expected), `${hostname}: ${response.body}`)
    }
    const siteCases = [
      ['testsite.test', 'bare-domain-ok'], ['explicit-http.test', 'explicit-http-ok'],
      ['explicit-https.test', 'explicit-https-ok'], ['upper.test', 'normalized-uppercase-ok'],
      ['wordpress-e2e.test', 'wordpress-fixture-ok'], ['laravel-e2e.test', 'laravel-fixture-ok'],
    ]
    for (const server of ['openlitespeed', 'apache', 'nginx']) {
      state = await store.getState()
      if (state.settings.selectedWebServer !== server) {
        // Resolve the full runtime replacement before starting the next server
        // or Site workflow. State updates become visible before replacement
        // finishes, so observing the selector alone races later GUI actions.
        await mainWindow.webContents.executeJavaScript(`(async()=>{await window.vhostra.saveSettings(${JSON.stringify({ ...state.settings, selectedWebServer: server })})})()`)
        await waitFor(`window.vhostra.getState().then(state=>state.settings.selectedWebServer===${JSON.stringify(server)})`)
      }
      for (const [hostname, marker] of siteCases) await probe(hostname, marker)
      await probe('explicit-https.test', 'explicit-https-ok', 'https')
      console.log(`${server}: HTTP/HTTPS host routing and browser-relevant responses passed.`)
    }
    progress('all three server routing checks passed')
    const rendererLoadCount = { value: 0 }
    mainWindow.webContents.on('did-start-loading', () => { rendererLoadCount.value++ })

    browserWindow = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: `vhostra-add-site-e2e-${process.pid}` } })
    const browserSession = browserWindow.webContents.session
    browserSession.webRequest.onBeforeSendHeaders({ urls: [`http://127.0.0.1:${ports.http}/*`] }, (details, callback) => callback({ requestHeaders: { ...details.requestHeaders, Host: 'testsite.test' } }))
    await withTimeout('Chromium local website navigation', browserWindow.loadURL(`http://127.0.0.1:${ports.http}/`), 20000)
    assert.match(await browserWindow.webContents.executeJavaScript('document.body.innerText'), /bare-domain-ok/, 'Chromium renders the Add Site domain through the selected web server')
    progress('Chromium rendered a locally routed website')

    const editedName = 'Bare domain edited in UI'
    const editPaneScrollTop = await evaluate(`document.querySelector('[aria-label="Edit Bare domain UI regression"]')?.closest('.overflow-auto')?.scrollTop`)
    progress('opening Edit Site from the lower Site list')
    await evaluate(`(()=>{const button=document.querySelector('[aria-label="Edit Bare domain UI regression"]');if(!button)throw Error('Missing Edit action');button.click()})()`)
    progress('Edit Site trigger clicked')
    await waitFor("document.querySelector('form')?.textContent.includes('Edit site')")
    progress('Edit Site form rendered')
    await waitFor(`(()=>{const form=document.querySelector('form'),pane=form?.closest('.overflow-auto'),rect=form?.getBoundingClientRect(),view=pane?.getBoundingClientRect();return form&&pane&&document.activeElement===form.querySelector('input')&&rect.top>=view.top&&rect.top<view.bottom})()`)
    await waitFor(`[...document.querySelectorAll('form button')].find(button=>button.textContent.trim()==='Save site')?.disabled===false`)
    assert.equal(await evaluate(`document.activeElement===document.querySelector('form input')`), true, 'Edit Site focuses its first editable field')
    progress('Edit Site form scrolled into view and focused')
    await evaluate(`(()=>{const input=document.querySelector('form input');const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;setter.call(input,${JSON.stringify(editedName)});input.dispatchEvent(new Event('input',{bubbles:true}));const submit=[...document.querySelectorAll('form button')].find(button=>button.textContent.trim()==='Save site');if(!submit)throw Error('Missing Edit Site save action');submit.click()})()`)
    progress('Edit Site save clicked')
    try { await waitFor(`[...document.querySelectorAll('p')].some(item=>item.textContent.trim()===${JSON.stringify(editedName)})`, 60000) }
    catch (error) { progress(`Edit Site save diagnostic: ${JSON.stringify(await evaluate(`(async()=>({form:document.querySelector('form')?.textContent,body:document.body.innerText.slice(-1200),sites:(await window.vhostra.getState()).sites.map(site=>site.name)}))()`))}`); throw error }
    await waitFor(`document.activeElement?.getAttribute('aria-label')===${JSON.stringify(`Edit ${editedName}`)}`)
    assert.ok(Math.abs(await evaluate(`document.querySelector('[aria-label="Edit ${editedName}"]')?.closest('.overflow-auto')?.scrollTop`) - editPaneScrollTop) < 2, 'saving Edit Site restores the prior content scroll position')
    assert.equal((await store.getState()).sites.some(site => site.name === editedName), true, 'Edit Site updates authoritative state and the visible list immediately')
    progress('Edit Site save restored scroll and focus')
    const editedSiteButton = `[aria-label=${JSON.stringify(`Edit ${editedName}`)}]`
    const editedSiteHttps = `document.querySelector(${JSON.stringify(editedSiteButton)})?.closest('.flex.flex-wrap.items-start.justify-between.gap-4')?.querySelector('section[aria-label="Local HTTPS"]')`
    const cancelPaneScrollTop = await evaluate(`document.querySelector('[aria-label="Edit ${editedName}"]')?.closest('.overflow-auto')?.scrollTop`)
    progress('reopening Edit Site to verify Cancel')
    await evaluate(`document.querySelector('[aria-label="Edit ${editedName}"]').click()`)
    await waitFor("document.querySelector('form')?.textContent.includes('Edit site') && document.activeElement===document.querySelector('form input')")
    await evaluate(`([...document.querySelectorAll('form button')].find(button=>button.textContent.trim()==='Cancel')).click()`)
    await waitFor(`document.activeElement?.getAttribute('aria-label')===${JSON.stringify(`Edit ${editedName}`)}`)
    assert.ok(Math.abs(await evaluate(`document.querySelector('[aria-label="Edit ${editedName}"]')?.closest('.overflow-auto')?.scrollTop`) - cancelPaneScrollTop) < 2, 'cancelling Edit Site restores the prior content scroll position')
    progress('Edit Site refreshed UI state')

    await evaluate(`(()=>{const pane=document.querySelector('[aria-label="Edit ${editedName}"]')?.closest('.overflow-auto');if(!pane)throw Error('Missing Site scroll pane');pane.scrollTop=0;const row=document.querySelector('[aria-label="Edit ${editedName}"]')?.closest('.flex.flex-wrap.items-start.justify-between.gap-4');const summary=[...row.querySelectorAll('summary')].find(item=>item.textContent.includes('Configuration and import details'));if(!summary)throw Error('Missing Site details disclosure');summary.focus();summary.click()})()`)
    try { await waitFor(`(()=>{const summary=[...document.querySelectorAll('summary')].find(item=>item.textContent.includes('Configuration and import details')&&item.closest('.flex.flex-wrap.items-start.justify-between.gap-4')?.querySelector('[aria-label="Edit ${editedName}"]'));const pane=summary?.closest('.overflow-auto'),rect=summary?.closest('details')?.getBoundingClientRect(),view=pane?.getBoundingClientRect();return summary?.closest('details')?.open&&document.activeElement===summary&&rect&&view&&rect.top>=view.top&&rect.top<view.bottom})()`) }
    catch (error) { progress(`Site disclosure diagnostic: ${JSON.stringify(await evaluate(`(()=>{const summary=[...document.querySelectorAll('summary')].find(item=>item.textContent.includes('Configuration and import details')&&item.closest('.flex.flex-wrap.items-start.justify-between.gap-4')?.querySelector('[aria-label="Edit ${editedName}"]'));const pane=summary?.closest('.overflow-auto'),rect=summary?.closest('details')?.getBoundingClientRect(),view=pane?.getBoundingClientRect();return {open:summary?.closest('details')?.open,focused:document.activeElement===summary,top:rect?.top,bottom:rect?.bottom,viewTop:view?.top,viewBottom:view?.bottom,scrollTop:pane?.scrollTop}})()`))}`); throw error }
    progress('offscreen Site details disclosure scrolled into view and kept keyboard focus')

    await evaluate(`(()=>{const section=${editedSiteHttps};const checkbox=section?.querySelector('input[type=checkbox]');if(!checkbox)throw Error('Missing HTTPS control for edited Site');if(checkbox.checked)checkbox.click()})()`)
    await waitFor(`window.vhostra.getState().then(state=>state.virtualHosts.find(host=>host.id===${JSON.stringify(bare.vhostId)})?.https.enabled===false)`)
    assert.equal(await evaluate(`${editedSiteHttps}?.querySelector('input[type=checkbox]').checked`), false, 'disabling HTTPS updates the edited Site control')
    progress('HTTPS disable state and control refreshed')
    progress('enabling HTTPS and waiting for verified runtime reload')
    await evaluate(`(()=>${editedSiteHttps}?.querySelector('input[type=checkbox]').click())()`)
    try { await waitFor(`window.vhostra.getState().then(state=>state.virtualHosts.find(host=>host.id===${JSON.stringify(bare.vhostId)})?.https.enabled===true)`, 90000) }
    catch (error) { progress(`HTTPS enable diagnostic: ${JSON.stringify(await evaluate(`(async()=>({host:(await window.vhostra.getState()).virtualHosts.find(host=>host.id===${JSON.stringify(bare.vhostId)}),section:${editedSiteHttps}?.parentElement?.textContent,alerts:[...document.querySelectorAll('[role="alert"],[role="status"]')].map(node=>node.textContent),body:document.body.innerText.slice(-2000)}))()`))}`); throw error }
    await waitFor(`(()=>{const control=${editedSiteHttps}?.querySelector('input[type=checkbox]');return control?.checked===true&&!control.disabled})()`, 15000)
    assert.equal(await evaluate(`${editedSiteHttps}?.querySelector('input[type=checkbox]').checked`), true, 'enabling HTTPS updates the edited Site control')
    await evaluate(`(()=>{const button=[...${editedSiteHttps}?.querySelectorAll('button')??[]].find(item=>item.textContent.trim()==='Renew certificate');if(!button)throw Error('Missing Renew certificate action');button.click()})()`)
    await waitFor(`${editedSiteHttps}?.parentElement?.querySelector('[role=status]')?.textContent.includes('Local certificate renewed and validated.')`)
    assert.match(await evaluate(`${editedSiteHttps}.textContent`), /Device trust:/, 'certificate trust status is rendered after renewal')
    progress('HTTPS toggles and renewal refreshed UI state')

    await evaluate('(()=>{window.confirm = () => true})()')
    await evaluate(`(()=>{const button=document.querySelector('[aria-label="Remove Explicit HTTP"]');if(!button)throw Error('Missing Remove action');button.click()})()`)
    await waitFor(`!document.querySelector('[aria-label="Edit Explicit HTTP"]')`)
    assert.equal((await store.getState()).sites.some(site => site.name === 'Explicit HTTP'), false, 'Remove Site updates authoritative state and the visible list immediately')
    assert.equal(await evaluate(`document.querySelector('#sites-result [role=status]')?.textContent.includes('Site removed successfully.')`), true, 'successful removal displays completion feedback')
    progress('Remove Site refreshed UI state')

    const repairCount = await evaluate(`[...document.querySelectorAll('button')].filter(item=>item.textContent.trim()==='Repair Site').length`)
    assert.ok(repairCount > 0, 'Repair Site actions remain available in the UI')
    const priorNotice = await evaluate(`document.querySelector('#sites-result [role=status]')?.textContent ?? ''`)
    await evaluate(`(()=>[...document.querySelectorAll('button')].find(item=>item.textContent.trim()==='Repair Site').click())()`)
    await waitFor(`document.querySelector('#sites-result [role=status]')?.textContent.length > 0 && document.querySelector('#sites-result [role=status]').textContent !== ${JSON.stringify(priorNotice)}`)
    assert.ok((await store.getState()).sites.some(site => site.name === editedName), 'repair refresh retains the authoritative site state')
    progress('Repair Site refreshed UI state')

    await nav('Dashboard')
    const expectedCount = (await store.getState()).sites.length
    await waitFor(`document.body.textContent.includes(${JSON.stringify(`${expectedCount} saved locally`)})`)
    assert.equal(await evaluate(`document.body.textContent.includes(${JSON.stringify(editedName)})`), true, 'Dashboard immediately reflects the edited site')
    assert.equal(BrowserWindow.getAllWindows().includes(mainWindow), true, 'site actions do not reload the Electron application window')
    assert.equal(rendererLoadCount.value, 0, 'site management does not reload the application renderer')
    assert.equal((await store.getState()).sites.length, JSON.parse(beforeStart).sites.length - 1, 'only the explicitly deleted synthetic site was removed')
    console.log('PASS real Electron Add/Edit/Remove/Repair UI refresh, Dashboard count, HTTPS enable/disable/renewal status, isolated Docker runtime, three web servers, HTTP/HTTPS, static/PHP fixtures, duplicate/invalid rejection, and retryable failure.')
    passed = true
  } catch (error) {
    console.error(`[gui-e2e] Acceptance failure: ${safeHarnessDiagnostic(error?.stack || error?.message || error)}`)
    if (runtime) {
      const current = runtime.current()
      const state = await store?.getState().catch(() => null)
      console.error(`[gui-e2e] Runtime rollback state: ${JSON.stringify({ runtimeState: current.state, runtimeMessage: safeHarnessDiagnostic(current.message), services: current.services, selectedWebServer: state?.settings?.selectedWebServer, selectedPhpVersion: state?.settings?.selectedPhpVersion })}`)
      try { console.error(`[gui-e2e] Scoped Docker status before cleanup: ${JSON.stringify(scopedDockerDiagnostics())}`) }
      catch { console.error('[gui-e2e] Scoped Docker status before cleanup: inspection unavailable') }
      const evidence = runtimeDiagnosticLines.slice(-180)
      console.error(`[gui-e2e] Redacted candidate/startup progress before cleanup (${evidence.length} lines):\n${evidence.join('\n') || 'No matching progress events were observed.'}`)
    }
  } finally {
    clearTimeout(deadline)
    browserWindow?.destroy()
    if (runtime) {
      runtimeUnsubscribe()
      try { await withTimeout('disposable Docker cleanup', runtime.resetRuntime(false), 30000) } catch (error) { console.error('Disposable Add Site Docker cleanup failed:', error); passed = false }
      try { runtime.dispose() } catch (error) { console.error('Disposable runtime disposal failed:', error); passed = false }
    }
    try { if (store) await (await import('../dist-electron/logs.js')).drainApplicationLogs() } catch {}
    const after = dockerState()
    try { assert.deepEqual(after, initialContainers, 'the existing Docker containers were not changed') } catch (error) { console.error(error); passed = false }
    await Promise.all([rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }), rm(projects, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })])
    app.exit(passed ? 0 : 1)
  }
}).catch(async error => {
  clearTimeout(readyDeadline)
  console.error('[gui-e2e] Electron readiness promise rejected', error)
  await Promise.all([rm(profile, { recursive: true, force: true }), rm(projects, { recursive: true, force: true })])
  app.exit(1)
})
