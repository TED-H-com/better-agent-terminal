import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../common.mjs';
import { newer, proposal } from '../sync-release.mjs';

test('only a newer stable version can produce a proposal', () => {
  assert.equal(newer('v3.2.9', 'v3.2.10'), true);
  assert.equal(newer('v3.2.9', 'v3.2.9'), false);
  assert.equal(newer('v3.2.9', 'v3.1.99'), false);
  for (const tag of ['v3.2.10-pre.0', 'refs/heads/main', 'v4.0.0\n', 'v4.0.0;']) {
    assert.throws(() => newer('v3.2.9', tag));
  }
});

for (const conflict of [true, false]) test('preserve fork-only files and record both parents, conflict=' + conflict, t => {
  const root = mkdtempSync(join(tmpdir(), 'sync-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (...args) => git(root, ...args).trim();
  const write = (name, text) => {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  const commit = () => {
    run('add', '.');
    run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    return run('rev-parse', 'HEAD');
  };
  run('init', '-q');
  write('app', 'original');
  write(".github/workflows/release.yml", "fork");
  const before = commit();
  write('app', 'upstream');
  write('.github/workflows/release.yml', 'changed');
  write('bac/new', 'collision');
  const next = commit();
  run('checkout', '-q', '--detach', before);
  write('bac/UPSTREAM_BASE.json', JSON.stringify({repository:'https://github.com/tony1223/better-agent-terminal', tag:'v1.0.0', commit:before}));
  write('.github/workflows/release.yml', 'fork');
  if (conflict) write('app', 'custom');
  const base = commit();
  const repo = join(root, 'bare');
  run('clone', '--quiet', '--bare', '.', repo);
  const {commit: head, conflicts, workflows} = proposal(repo, base, next, 'v1.0.1');
  const show = file => git(repo, 'show', head + ':' + file).trim();
  assert.equal(git(repo, 'show', '-s', '--format=%P', head).trim(), base + ' ' + next);
  assert.equal(show('app'), conflict ? 'custom' : 'upstream');
  assert.equal(show('.github/workflows/release.yml'), 'fork');
  assert.throws(() => show('bac/new'));
  assert.deepEqual(conflicts, conflict ? ['app'] : []);
  assert.equal(workflows, '.github/workflows/release.yml');
  assert.equal(JSON.parse(show('bac/UPSTREAM_BASE.json')).commit, conflict ? before : next);
});
