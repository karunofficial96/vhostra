import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, rm, writeFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isWordPressRoot, siteCommandOwner, validateSiteCommand } from '../dist-electron/site-command.js'

test('Site command input stays a single bounded command and is never shell-expanded by the host', () => {
  assert.equal(validateSiteCommand('wp core version'), 'wp core version')
  assert.equal(validateSiteCommand('composer install --no-interaction'), 'composer install --no-interaction')
  assert.equal(validateSiteCommand('printf "%s" "$HOME"'), 'printf "%s" "$HOME"')
  for (const input of ['', '  ', 'wp\nrm -rf /', 'wp\rhelp', 'wp\0help', 'x'.repeat(4097), undefined]) {
    assert.throws(() => validateSiteCommand(input))
  }
})

test('WordPress detection is local and recognizes only a core document root', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-wp-detect-'))
  try {
    assert.equal(await isWordPressRoot(root), false)
    await writeFile(path.join(root, 'wp-load.php'), '<?php')
    await mkdir(path.join(root, 'wp-includes'))
    await writeFile(path.join(root, 'wp-includes', 'version.php'), '<?php')
    assert.equal(await isWordPressRoot(root), true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Site command owner is a verified non-root document-root owner', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-command-owner-'))
  try {
    const owner = await siteCommandOwner(root)
    const details = await stat(root)
    assert.ok(owner.uid > 0)
    assert.equal(owner.uid, details.uid)
    assert.equal(owner.gid, details.gid)
    await assert.rejects(siteCommandOwner('relative/path'), /safely mount/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Alma runtime pins signed WP-CLI and checksum-verified Composer with selected PHP wrappers', async () => {
  const { readFile } = await import('node:fs/promises')
  const dockerfile = await readFile('runtime-image/Dockerfile', 'utf8')
  const siteCli = await readFile('runtime-image/site-cli.sh', 'utf8')
  assert.match(dockerfile, /wp-cli\/wp-cli\/releases\/download\/v3\.0\.1/)
  assert.match(dockerfile, /63AF7AA15067C05616FDDD88A3A2E8F226F0BC06/)
  assert.match(dockerfile, /gpg --batch --verify/)
  assert.match(dockerfile, /getcomposer\.org\/download\/2\.11\.3\/composer\.phar/)
  assert.match(dockerfile, /sha256sum -c/)
  assert.match(dockerfile, /opt\/remi\/php\$\{VHOSTRA_LSPHP_VERSION/)
  assert.match(siteCli, /mysqli\.default_socket=\/tmp\/mysql\.sock/)
  assert.match(siteCli, /memory_limit=512M/)
})
