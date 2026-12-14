import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, rm, writeFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildSiteToolCommand, isWordPressRoot, resolveCommandSite, siteCommandOwner, validateSiteCommand } from '../dist-electron/site-command.js'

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

test('External Site CLI resolves the deepest registered root and rejects cross-Site selection', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-command-sites-'))
  try {
    const parent = path.join(root, 'parent'), child = path.join(parent, 'child'), nested = path.join(child, 'src')
    await mkdir(nested, { recursive: true })
    const sites = [
      { id: 'parent-id', name: 'Parent', url: 'http://parent.test', documentRoot: parent },
      { id: 'child-id', name: 'Child', url: 'http://child.test', documentRoot: child },
      { id: 'built-in', name: 'Localhost', url: 'http://localhost', documentRoot: root, builtIn: 'localhost' },
    ]
    assert.equal((await resolveCommandSite(sites, nested)).id, 'child-id')
    assert.equal((await resolveCommandSite(sites, parent)).id, 'parent-id')
    assert.equal((await resolveCommandSite(sites, root, 'parent.test')).id, 'parent-id')
    await assert.rejects(resolveCommandSite(sites, nested, 'parent.test'), /inside another registered Site/)
    await assert.rejects(resolveCommandSite(sites, root), /No registered Vhostra Site/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('External Site CLI maps the working directory and shell-quotes every argument', () => {
  const root = path.resolve('/tmp/vhostra-command-root')
  const nested = path.join(root, 'folder with spaces')
  const command = buildSiteToolCommand('composer', ['run-script', 'say', "a'b; touch /tmp/nope"], root, nested)
  assert.match(command, /^cd -- '\/workspace\/folder with spaces' && exec 'composer' 'run-script' 'say'/)
  assert.ok(command.endsWith("'a'\\''b; touch /tmp/nope'"))
  assert.equal(buildSiteToolCommand('php', ['artisan', 'route:list'], root, nested, true), "cd -- '/workspace' && exec 'php' 'artisan' 'route:list'")
  assert.throws(() => buildSiteToolCommand('wp', ['core\nversion'], root, nested), /single-line/)
  assert.throws(() => buildSiteToolCommand('wp', ['info'], root, path.resolve('/tmp/outside')), /outside/)
})

test('Site CLI documentation documents only the current runner and includes official references', async () => {
  const { readFile } = await import('node:fs/promises')
  const docs = await readFile('docs/site-command-line.md', 'utf8')
  for (const fragment of ['vhostra php -v', 'vhostra composer install --no-interaction', 'vhostra wp core version', 'php artisan route:list', 'non-interactive', 'Tailwind CSS', 'https://developer.wordpress.org/cli/commands/', 'https://getcomposer.org/doc/', 'https://www.php.net/manual/en/features.commandline.php', 'https://laravel.com/docs/artisan']) assert.ok(docs.includes(fragment), fragment)
})

test('Alma runtime pins signed WP-CLI and checksum-verified Composer with selected PHP wrappers', async () => {
  const { readFile } = await import('node:fs/promises')
  const dockerfile = await readFile('runtime-image/Dockerfile', 'utf8')
  const siteCli = await readFile('runtime-image/site-cli.sh', 'utf8')
  assert.match(dockerfile, /wp-cli\/wp-cli\/releases\/download\/v3\.0\.1/)
  assert.match(dockerfile, /63AF7AA15067C05616FDDD88A3A2E8F226F0BC06/)
  assert.match(dockerfile, /gpg --batch --verify/)
  assert.match(dockerfile, /getcomposer\.org\/download\/2\.11\.4\/composer\.phar/)
  assert.match(dockerfile, /564e8ef1c09f08d3e3244b652e61379ee5153a8ea014debce0490ac9f81ec8de/)
  assert.match(dockerfile, /sha256sum -c/)
  assert.match(dockerfile, /opt\/remi\/php\$\{VHOSTRA_LSPHP_VERSION/)
  assert.match(siteCli, /mysqli\.default_socket=\/tmp\/mysql\.sock/)
  assert.match(siteCli, /memory_limit=512M/)
  const runtime = await readFile('electron/runtime.ts', 'utf8')
  assert.match(runtime, /--tmpfs', '\/tmp:rw,nosuid,nodev,noexec,size=512m'/)
  assert.match(runtime, /'--memory', '1g'/)
  assert.match(runtime, /'--security-opt', 'no-new-privileges'/)
  assert.match(runtime, /'--cap-drop', 'ALL'/)
  assert.match(runtime, /'--read-only'/)
})
