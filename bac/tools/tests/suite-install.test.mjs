import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('private install rejects damaged updates, preserves a choice and rolls back', { skip: process.platform !== 'linux' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'suite-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const payload = join(home, 'payload');
  const installer = join(home, 'suite-install.py');
  writeFileSync(installer, readFileSync(fileURLToPath(new URL('../suite-install.py', import.meta.url))));
  const files = {};
  for (const name of ['launch', 'bin/bat-suite', 'lib/BAT Suite/batc-managed-runtime', 'lib/BAT Suite/node-runtime/node']) {
    const path = join(payload, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name, {mode:0o700});
    files[name] = createHash('sha256').update(name).digest('hex');
  }
  const install = (...args) => spawnSync('python3', ['-I', installer, ...args],
    { env: { HOME:home, PATH:process.env.PATH }, encoding:'utf8' });
  const setVersion = version => writeFileSync(join(payload, 'suite.json'), JSON.stringify({version, files}));
  const current = () => readlinkSync(join(home, '.local/opt/bat-suite/current'));
  setVersion('1.0.0-suite.1');
  assert.equal(install().status, 0);
  const choice = join(home, '.local/share/com.tedh.bat-suite/bac/dashboard.json');
  assert.match(JSON.parse(readFileSync(choice)).program, /batc-managed-runtime$/);
  writeFileSync(choice, 'saved');
  const original = current();
  setVersion('1.0.0-suite.2');
  writeFileSync(join(payload, 'launch'), 'changed');
  assert.notEqual(install().status, 0);
  assert.equal(current(), original);
  writeFileSync(join(payload, 'launch'), 'launch');
  assert.equal(install().status, 0);
  assert.notEqual(current(), original);
  assert.equal(install('--rollback').status, 0);
  assert.equal(current(), original);
  assert.equal(readFileSync(choice, 'utf8'), 'saved');
});
