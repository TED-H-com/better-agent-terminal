// The folder that keeps the agents' settings is the application's own folder in its data
// directory. The app also keeps its Dashboard choice and the files for the Connector there, so
// it is created readable and writable by this account only, whatever the account's umask.

import * as assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'bac-sidecar-folder-'))
process.env.BAT_SIDECAR_DATA_DIR = join(root, 'unused')
const agents = await import('../../../node-sidecar/src/bac/agents.mjs')

after(() => rmSync(root, { recursive: true, force: true }))

const mode = (path) => statSync(path).mode & 0o777

function withUmask(mask, data, run) {
  const umask = process.umask(mask)
  const before = process.env.BAT_SIDECAR_DATA_DIR
  process.env.BAT_SIDECAR_DATA_DIR = data
  try {
    run()
  } finally {
    process.umask(umask)
    process.env.BAT_SIDECAR_DATA_DIR = before
  }
}

test('a umask that leaves group write still gives a private folder; the data directory keeps its mode', { skip: process.platform === 'win32' }, () => {
  const data = join(root, 'existing')
  mkdirSync(data)
  chmodSync(data, 0o755)
  withUmask(0o002, data, () => agents.configureAgent('agy', { args: ['--fast'] }))
  assert.equal(mode(join(data, 'bac')).toString(8), '700')
  assert.equal(mode(join(data, 'bac', 'agents.json')).toString(8), '600')
  assert.equal(mode(data).toString(8), '755')
})

test('a missing data directory is created along with the folder, both private', { skip: process.platform === 'win32' }, () => {
  const data = join(root, 'missing', 'data')
  withUmask(0o002, data, () => agents.configureAgent('agy', {}))
  assert.equal(mode(join(data, 'bac')).toString(8), '700')
  assert.equal(mode(data).toString(8), '700')
  assert.equal(mode(join(root, 'missing')).toString(8), '700')
})
