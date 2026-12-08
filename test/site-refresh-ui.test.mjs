import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const [app, siteDetails, previewCard] = await Promise.all([
  readFile('src/App.tsx', 'utf8'),
  readFile('src/components/SiteDetails.tsx', 'utf8'),
  readFile('src/components/SitePreviewCard.tsx', 'utf8'),
])

test('successful Add Site and Edit Site apply the authoritative IPC snapshot immediately', () => {
  assert.match(app, /const acceptState = \(next: VhostraState\) => \{ \+\+stateRevision\.current; setState\(next\)/)
  assert.match(app, /const refreshSiteData = async \(snapshot\?: VhostraState\) => \{ if \(snapshot\) acceptState\(snapshot\)/)
  assert.match(app, /await onSaved\([\s\S]*?result\?\.state\)/)
  assert.match(app, /onSaved=\{async \(message, snapshot\) => \{ setEditing\(null\); await refresh\(snapshot\)/)
  assert.match(app, /const \[name, setName\][\s\S]*?busyRef = useRef\(false\)/)
  assert.match(app, /if \(busyRef\.current\) return; busyRef\.current = true/)
})

test('older asynchronous site-state reads cannot replace newer snapshots and site changes do not poll', () => {
  const refresh = app.slice(app.indexOf('const refresh = async () =>'), app.indexOf('const refreshSiteData = async'))
  assert.match(refresh, /const revision = \+\+stateRevision\.current/)
  assert.match(refresh, /if \(revision === stateRevision\.current\) \{ setState\(next\)/)
  assert.match(app, /const acceptState = \(next: VhostraState\) => \{ \+\+stateRevision\.current; setState\(next\)/)
  assert.doesNotMatch(app, /setInterval\s*\(/)
})

test('Dashboard site count uses refreshed state and preview-card repair refreshes site data', () => {
  assert.match(app, /<SitesGrid sites=\{state\.sites\}/)
  assert.match(app, /refreshSiteData=\{refreshSiteData\}/)
  assert.match(app, /<SitePreviewCard[^>]*onRepair=\{refreshSiteData\}/)
  assert.match(previewCard, /await window\.vhostra\?\.repairSite\(site\.vhostId\); await onRepair\?\.\(\)/)
})

test('site HTTPS and certificate actions refresh visible state and prevent parallel actions', () => {
  assert.match(siteDetails, /const result = await window\.vhostra!\.updateSite\([\s\S]*?await refresh\(result\.state\)/)
  for (const action of ['changeLocalCertificateTrust', 'rotateLocalCertificateAuthority', 'renewLocalCertificate']) {
    const start = siteDetails.indexOf(`window.vhostra!.${action}`)
    assert.notEqual(start, -1, `${action} remains wired to its UI action`)
    assert.match(siteDetails.slice(start), /await refresh\(\); setCertificate\(await window\.vhostra!\.localCertificateTrust\(\)\)/)
  }
  assert.match(siteDetails, /\[host\?\.https\.enabled, state\.virtualHosts\]/)
  assert.match(siteDetails, /const busyRef = useRef\(false\)/)
  assert.match(siteDetails, /if \(busyRef\.current\) return; busyRef\.current = true/)
})
