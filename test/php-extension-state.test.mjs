import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const helper = path.resolve('runtime-image/php-extension-state.sh')
const root = await mkdtemp(path.join(os.tmpdir(), 'vhostra-php-extension-state-'))

try {
  const directory = path.join(root, 'php.d')
  await mkdir(directory)
  const xmlInis = ['20-dom.ini', '20-xml.ini', '20-xmlreader.ini', '20-xmlwriter.ini', '20-simplexml.ini', '20-libxml.ini']
  for (const name of xmlInis) await writeFile(path.join(directory, name), '; fixture\n')

  const configure = enabled => spawnSync('sh', ['-c', '. "$1"; vhostra_configure_extension_dir "$2" xml "$3"', 'sh', helper, directory, String(enabled)], { encoding: 'utf8' })
  let result = configure(false)
  assert.equal(result.status, 0, result.stderr)
  let names = await readdir(directory)
  for (const name of xmlInis.slice(0, 5)) assert.ok(names.includes(`${name}.disabled`), `${name} is disabled`)
  assert.ok(names.includes('20-libxml.ini'), 'core libxml remains enabled')

  result = configure(true)
  assert.equal(result.status, 0, result.stderr)
  names = await readdir(directory)
  for (const name of xmlInis) assert.ok(names.includes(name), `${name} is enabled`)
  assert.ok(!names.includes('20-libxml.ini.disabled'), 'core libxml is never toggled with the XML package')

  await writeFile(path.join(directory, '40-apcu.ini'), '; fixture\n')
  await writeFile(path.join(directory, '50-apcu-other.ini'), '; not a package INI\n')
  result = spawnSync('sh', ['-c', '. "$1"; vhostra_configure_extension_dir "$2" apcu false', 'sh', helper, directory], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  names = await readdir(directory)
  assert.ok(names.includes('40-apcu.ini.disabled'))
  assert.ok(names.includes('50-apcu-other.ini'), 'only an exact extension INI is changed')
} finally {
  await rm(root, { recursive: true, force: true })
}
