import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

// Without its `zip` feature the updater plugin installs a download as it is:
// it unpacks neither a .zip on Windows nor a .tar.gz on Linux.
test('the updater is built without archive support only when no updater is shipped or releases publish bare installers', () => {
  const requirement = read('src-tauri/Cargo.toml').split('\n').find(line => line.startsWith('tauri-plugin-updater = '));
  assert.ok(requirement, 'src-tauri/Cargo.toml no longer requires tauri-plugin-updater on one line; review this check');
  const archives = !requirement.includes('default-features = false') || /features = \[[^\]]*"zip"/.test(requirement);
  const config = JSON.parse(read('src-tauri/tauri.conf.json'));
  if (config.bundle?.createUpdaterArtifacts === false) {
    assert.equal(config.plugins?.updater, undefined);
    assert.match(read('src-tauri/src/bac/updates.rs'), /const WITHHELD_REASON: Option<&str> =\s*Some\(/);
    return;
  }
  const bare = config.bundle?.createUpdaterArtifacts === true;
  assert.ok(archives || bare, 'bundle.createUpdaterArtifacts is no longer true, so releases may publish archived installers that this build cannot unpack; restore the default features of tauri-plugin-updater in src-tauri/Cargo.toml');
});
