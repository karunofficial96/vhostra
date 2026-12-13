import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveManagedOwnershipDirectory } from '../dist-electron/runtime.js'

test('managed ownership resolution accepts canonical aliases without weakening descendant checks', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'vhostra-owner-path-'))
  try {
    const root = path.join(temporary, 'managed')
    await mkdir(root)
    const canonicalRoot = await realpath(root)
    const data = path.join(canonicalRoot, 'data')
    await mkdir(data)
    const alias = `${canonicalRoot}-alias`
    await symlink(canonicalRoot, alias, 'dir')

    assert.equal(await resolveManagedOwnershipDirectory(canonicalRoot, path.join(alias, 'data')), data)
    assert.equal(await resolveManagedOwnershipDirectory(canonicalRoot, path.join(canonicalRoot, 'not-created')), null)
    await symlink(path.join(temporary, 'outside'), path.join(canonicalRoot, 'redirect'), 'dir')
    await assert.rejects(
      resolveManagedOwnershipDirectory(canonicalRoot, path.join(canonicalRoot, 'redirect')),
      /unexpected managed path/,
    )
    await assert.rejects(
      resolveManagedOwnershipDirectory(canonicalRoot, `${canonicalRoot}-sibling`),
      /outside Vhostra storage/,
    )
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})
