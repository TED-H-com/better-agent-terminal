import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isMain, main } from './common.mjs';
export function testScripts(scripts) {
  const pipeline = scripts['verify:tauri-pre-ci'];
  if (!pipeline) throw new Error('Missing verify:tauri-pre-ci; review upstream test entrypoint');
  const names = [...new Set([...pipeline.matchAll(/\bpnpm\s+run\s+(test:[\w:-]+)/g)].map(m => m[1]).concat('test:sidecar'))];
  for (const name of names) if (!scripts[name]) throw new Error(`Missing test script: ${name}`);
  return names;
}
// Upstream keeps some test files that no package script runs. They are found
// here, so no upstream file has to change for them to count.
export function unlistedTestFiles(scripts, files) {
  const named = new Set(Object.values(scripts).flatMap(script => script.split(/\s+/)).map(word => word.replace(/^\.\//, '')));
  return files.filter(file => /\.test\.(ts|mjs)$/.test(file) && !named.has(`tests/${file}`)).sort();
}
export const fileCommand = file => file.endsWith('.ts') ? ['pnpm', 'exec', 'tsx', `tests/${file}`] : ['node', `tests/${file}`];
if (isMain(import.meta.url)) main(() => {
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
  const wrapperIndex = process.argv.indexOf('--wrapper');
  const wrapper = wrapperIndex === -1 ? null : process.argv[wrapperIndex + 1];
  if (wrapperIndex !== -1 && !wrapper) throw new Error('--wrapper requires an executable');
  const runs = [
    ...testScripts(scripts).map(name => ({ name, command: wrapper ? [wrapper, name] : ['pnpm', 'run', name] })),
    ...unlistedTestFiles(scripts, readdirSync('tests')).map(file => ({ name: `tests/${file}`, command: wrapper ? [wrapper, '--', ...fileCommand(file)] : fileCommand(file) })),
  ];
  if (process.argv.includes('--list')) { console.log(runs.map(run => run.name).join('\n')); return; }
  let failed = 0;
  for (const { name, command } of runs) {
    console.log(`\n::group::${name}`);
    const start = Date.now();
    const result = spawnSync(command[0], command.slice(1), { stdio: 'inherit' });
    const code = result.status ?? 1;
    console.log(`BAC_TEST_RESULT ${name} exit=${code} seconds=${((Date.now() - start) / 1000).toFixed(1)}`);
    console.log('::endgroup::');
    if (code) failed++;
  }
  console.log(`BAC_TEST_TOTAL pass=${runs.length - failed} fail=${failed} skip=0`);
  if (failed) throw new Error(`${failed} upstream tests failed`);
});
