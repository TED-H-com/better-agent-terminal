import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = file => readFileSync(new URL(`../../../src-tauri/src/${file}`, import.meta.url), 'utf8');
const commands = read('commands/update.rs');
const compact = source => source.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim();

// Pin the first statements. A marker alone could survive below a request or updater construction.
for (const [command, version, reply] of [
  ['update_check', 'current_version', 'update_fallback(&current_version)'],
  ['update_check_native', 'current', 'crate::bac_updates::check_native(&current, &channel)'],
  ['update_install', null, 'crate::bac_updates::install()'],
]) {
  test(`${command} returns before any update work`, () => {
    const signature = new RegExp(`pub async fn ${command}\\([^{}]*\\) -> Result<Value, BridgeError> \\{`);
    const body = commands.split(signature);
    assert.equal(body.length, 2, 'expected one command definition');
    const first = version ? `let ${version} = app.package_info().version.to_string(); ` : '';
    const guard = `if crate::bac_updates::WITHHELD_REASON.is_some() { return Ok(${reply}); }`;
    assert.ok(compact(body[1]).startsWith(first + guard), `expected initial return in ${command}`);
  });
}

test('the updater plugin exposes no direct IPC while updates are withheld', () => {
  const source = compact(read('lib.rs'));
  assert.equal(source.match(/tauri_plugin_updater::Builder/g)?.length, 1);
  assert.ok(source.includes('if bac_updates::WITHHELD_REASON.is_none() { builder = builder.plugin(tauri_plugin_updater::Builder::new().build()); }'));
});

test('suite packages keep a distinct identity and cannot install upstream releases', () => {
  const config = JSON.parse(read('../tauri.conf.json'));
  assert.equal(config.identifier, 'com.tedh.bat-suite');
  assert.equal(config.productName, 'BAT Suite');
  assert.equal(config.mainBinaryName, 'bat-suite');
  assert.equal(config.bundle.createUpdaterArtifacts, false);
  assert.equal(config.plugins.updater, undefined);
  assert.doesNotMatch(commands, /tony1223\/better-agent-terminal/);
  assert.match(commands, /TED-H-com\/better-agent-terminal\/releases/);
  assert.match(read('app_data.rs'), /const ELECTRON_PRODUCT_NAME: &str = "BAT Suite"/);
});
