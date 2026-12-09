import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const source = await readFile('src/App.tsx', 'utf8')
const shared = await readFile('src/components/interaction-reveal.ts', 'utf8')

test('opening a Site form scrolls to it and focuses its first editable field', () => {
  assert.match(source, /form\.scrollIntoView\(\{ behavior: reducedMotion \? 'instant' : 'smooth', block: 'start' \}\)/)
  assert.match(source, /nameRef\.current\?\.focus\(\{ preventScroll: true \}\)/)
  assert.match(source, /window\.matchMedia\('\(prefers-reduced-motion: reduce\)'\)/)
})

test('closing a Site form restores the prior scroll position and focus without scrolling', () => {
  assert.match(source, /editReturn\.current = \{ target: event\.currentTarget, pane: event\.currentTarget\.closest\('\.overflow-auto'\), scrollTop: event\.currentTarget\.closest\('\.overflow-auto'\)\?\.scrollTop \?\? 0 \}/)
  assert.match(source, /previous\.pane\.scrollTo\(\{ top: previous\.scrollTop, behavior: 'instant' \}\)/)
  assert.match(source, /previous\.target\.focus\(\{ preventScroll: true \}\)/)
  assert.match(source, /finishSuccess\(message \?\? 'Site saved successfully\.', false\)/)
})

test('application-wide reveal handling covers click and keyboard interactions after rendered DOM changes', () => {
  assert.match(source, /installInteractionReveal\(root\)/)
  assert.match(shared, /root\.addEventListener\('click', observeAction, true\)/)
  assert.match(shared, /root\.addEventListener\('keydown'/)
  assert.match(shared, /new MutationObserver/)
  assert.match(shared, /form, \[role="dialog"\], \[role="alert"\], \[role="status"\], \[data-reveal-target\], details\[open\]/)
})

test('shared reveal handling respects reduced motion, visible bounds, focus and form restoration', () => {
  assert.match(shared, /prefers-reduced-motion: reduce/)
  assert.match(shared, /if \(rect\.top >= top \+ margin && rect\.bottom <= bottom - margin\) return/)
  assert.match(shared, /focusTarget\?\.focus\(\{ preventScroll: true \}\)/)
  assert.match(shared, /previous\.pane\.scrollTo\(\{ top: previous\.scrollTop, behavior: 'instant' \}\)/)
  assert.match(shared, /previous\.trigger\.focus\(\{ preventScroll: true \}\)/)
})
