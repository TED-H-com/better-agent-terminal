// Run from a trusted installation. Never check out or execute the fetched tree.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const upstream = 'tony1223/better-agent-terminal';
const fork = 'TED-H-com/better-agent-terminal';
const repository = 'https://github.com/' + upstream;
const sha = /^[a-f0-9]{40}$/;
const gitEnv = {
  ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'BAT Suite sync', GIT_AUTHOR_EMAIL: 'noreply@github.com',
  GIT_COMMITTER_NAME: 'BAT Suite sync', GIT_COMMITTER_EMAIL: 'noreply@github.com',
};

export function newer(current, next) {
  const parse = tag => {
    if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) throw new Error('Expected a stable release tag');
    return tag.slice(1).split('.').map(BigInt);
  };
  const before = parse(current);
  const after = parse(next);
  const i = before.findIndex((x, index) => x !== after[index]);
  return i !== -1 && after[i] > before[i];
}

function runner(dir) {
  return (args, input) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: dir, input, env: gitEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).replace(/\n$/, '');
}

// Keep the trusted CI definitions. Workflow changes always require manual review.
// For conflicts, keep the fork files in a draft and enumerate unresolved paths.
// The base stays unchanged until conflicts have been explicitly resolved.
export function proposal(dir, base, next, tag) {
  const git = runner(dir);
  const previous = JSON.parse(git(['show', base + ':bac/UPSTREAM_BASE.json']));
  if (previous.repository !== repository || !sha.test(previous.commit) || !sha.test(next)
      || !sha.test(base) || !newer(previous.tag, tag)) throw new Error('Unexpected release identity');
  git(['merge-base', '--is-ancestor', previous.commit, next]);
  git(['merge-base', '--is-ancestor', previous.commit, base]);
  let result;
  try {
    result = git(['merge-tree', '--write-tree', '--name-only', '-z', base, next]);
  } catch (err) {
    if (err.status !== 1) throw err;
    result = err.stdout;
  }
  const [tree, ...names] = result.split('\0');
  if (!sha.test(tree)) throw new Error('Missing merge result');
  const conflicts = names.slice(0, names.indexOf('') < 0 ? names.length : names.indexOf('')).filter(Boolean);
  git(['read-tree', tree]);
  const restore = path => {
    const spec = ':(literal)' + path;
    const paths = git(['ls-files', '-z', '--', spec]);
    if (paths) {
      const remove = paths.split('\0').filter(Boolean).map(file => '0 ' + '0'.repeat(40) + '\t' + file + '\0');
      git(['update-index', '-z', '--index-info'], remove.join(''));
    }
    const kept = git(['ls-tree', '-rz', base, '--', spec]);
    if (kept) git(['update-index', '-z', '--index-info'], kept);
  };
  for (const path of [...conflicts, '.github', 'bac']) restore(path);
  const workflows = git(['diff', '--name-only', previous.commit, next, '--', '.github']);
  if (!conflicts.length) {
    const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify({ repository, tag, commit: next }) + '\n');
    git(['update-index', '--add', '--cacheinfo', '100644,' + blob + ',bac/UPSTREAM_BASE.json']);
  }
  const finalTree = git(['write-tree']);
  const commit = git(['commit-tree', finalTree, '-p', base, '-p', next, '-m', 'Merge upstream ' + tag + ' for compatibility review']);
  return { commit, conflicts, workflows };
}

function main() {
  const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' }).trim();
  const api = path => JSON.parse(gh('api', path));
  const latest = api('repos/' + upstream + '/releases/latest');
  if (latest.prerelease || latest.draft) throw new Error('Expected a published stable release');
  const tag = latest.tag_name;
  const base = api('repos/' + fork + '/branches/main').commit.sha;
  const pin = api('repos/' + fork + '/contents/bac/UPSTREAM_BASE.json?ref=' + base);
  const current = JSON.parse(Buffer.from(pin.content, 'base64'));
  if (!newer(current.tag, tag)) return console.log('Current upstream release:', current.tag);
  const branch = 'sync/upstream-' + tag;
  const pulls = api('repos/' + fork + '/pulls?state=all&head=TED-H-com:' + branch);
  if (pulls.length) return console.log('Already proposed:', pulls[0].html_url);
  if (!process.argv.includes('--publish')) return console.log('Available:', tag);
  const dir = mkdtempSync(join(homedir(), '.bat-suite-sync-'));
  try {
    const git = runner(dir);
    git(['init', '--bare', '--quiet']);
    const remote = 'https://github.com/' + fork + '.git';
    git(['fetch', '--no-tags', remote, 'refs/heads/main:refs/heads/main']);
    git(['fetch', '--no-tags', repository + '.git', 'refs/tags/' + tag]);
    const next = git(['rev-parse', 'FETCH_HEAD^{commit}']);
    if (git(['rev-parse', 'main']) !== base) throw new Error('Fork changed during preparation');
    const { commit, conflicts, workflows } = proposal(dir, base, next, tag);
    const ref = 'refs/heads/' + branch;
    const existing = git(['ls-remote', remote, ref]);
    if (existing) {
      git(['fetch', '--no-tags', remote, ref]);
      if (git(['show', '-s', '--format=%T %P', 'FETCH_HEAD']) !== git(['show', '-s', '--format=%T %P', commit]))
        throw new Error('Existing proposal has changed. Review it manually.');
    } else {
      git(['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
        'push', remote, commit + ':' + ref]);
    }
    const body = [
      'Review upstream ' + tag + ' (' + next + ') against ' + base + '.',
      'Follow bac/SYNC.md and review the inventory, security floors and all compatibility checks before merging.',
      'The fork keeps its own bac/ and .github/ files. Upstream changes under .github/: ' + (workflows ? 'review required' : 'none') + '.',
      conflicts.length ? 'Unresolved paths kept at fork versions: ' + conflicts.length + '. Resolve manually and update bac/UPSTREAM_BASE.json before marking ready.' : 'No automatic conflict resolutions.',
    ].join('\n\n');
    console.log(gh('api', '-X', 'POST', 'repos/' + fork + '/pulls', '-f', 'head=' + branch, '-f', 'base=main',
      '-F', 'draft=true', '-f', 'title=Review upstream ' + tag, '-f', 'body=' + body, '--jq', '.html_url'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
