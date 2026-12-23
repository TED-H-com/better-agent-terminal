// The texts of the settings form for one agent, and what they stand for.

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  envLines, formOf, joinArgs, launchSettings, parseEnv, splitArgs,
} from '../../../renderer/src/bac/agent-settings.ts'
import type { OfferedAgent } from '../../../renderer/src/bac/agents.ts'

const agent = (over: Partial<OfferedAgent> = {}): OfferedAgent => ({
  id: 'agy', name: 'Antigravity', presets: ['agy-agent', 'agy-agent-worktree'],
  command: 'agy', args: ['acp'], defaultCommand: 'agy', defaultArgs: ['acp'], env: {},
  path: '/usr/bin/agy', available: true, custom: false, signIn: 'agy login', remote: false,
  ...over,
})

test('a line of arguments is split at spaces, and quotes keep what they hold', () => {
  assert.deepEqual(splitArgs(''), [])
  assert.deepEqual(splitArgs('   '), [])
  assert.deepEqual(splitArgs('  acp   --verbose '), ['acp', '--verbose'])
  assert.deepEqual(splitArgs('agent\tstdio'), ['agent', 'stdio'])
  assert.deepEqual(splitArgs('agent stdio --name "My Agent"'), ['agent', 'stdio', '--name', 'My Agent'])
  assert.deepEqual(splitArgs(`--say 'he said "hi"'`), ['--say', 'he said "hi"'])
  assert.deepEqual(splitArgs(`--say "it's"`), ['--say', "it's"])
  assert.deepEqual(splitArgs('--dir="C:\\Program Files\\Agent" -x'), ['--dir=C:\\Program Files\\Agent', '-x'])
  assert.deepEqual(splitArgs('before"in the middle"after'), ['beforein the middleafter'])
  assert.deepEqual(splitArgs('"" x \'\''), ['', 'x', ''])
})

test('a quote that is not closed is not guessed at', () => {
  assert.equal(splitArgs('--name "My Agent'), null)
  assert.equal(splitArgs("it's"), null)
  assert.equal(splitArgs('"'), null)
})

test('arguments written as a line are read back as they were', () => {
  assert.equal(joinArgs([]), '')
  assert.equal(joinArgs(['agent', 'stdio']), 'agent stdio')
  assert.equal(joinArgs(['--name', 'My Agent']), '--name "My Agent"')
  assert.equal(joinArgs(['say "hi"']), `'say "hi"'`)
  assert.equal(joinArgs(['']), '""')

  for (const args of [
    [], ['acp'], ['agent', 'stdio'], [''], ['', 'x', ''], ['a b'], ['"'], ["'"], [`"'`], [`'"`],
    [`both " and '`], [`a"b'c"d`], [`""`], ['tab\there'], ['--dir=C:\\Program Files\\Agent'], ['a', 'b c', `d'e`, `f"g`, `h'"i`],
  ]) {
    assert.deepEqual(splitArgs(joinArgs(args)), args, JSON.stringify(args))
  }
})

test('lines of NAME=value are the environment variables of the agent', () => {
  assert.deepEqual(parseEnv(''), { env: {} })
  assert.deepEqual(parseEnv('\n  \n'), { env: {} })
  assert.deepEqual(parseEnv('A=1\nB=two words\n\nC='), { env: { A: '1', B: 'two words', C: '' } })
  assert.deepEqual(parseEnv('URL=https://example.test/?a=b&c=d'), { env: { URL: 'https://example.test/?a=b&c=d' } })
  assert.deepEqual(parseEnv('A=1\r\nB=2\r\n'), { env: { A: '1', B: '2' } })
  assert.deepEqual(parseEnv('  _name1 = kept as it is '), { env: { _name1: ' kept as it is ' } })
})

test('a line that is not NAME=value, or names a variable again, is told by its number', () => {
  assert.deepEqual(parseEnv('A=1\nnot a line'), { line: 2 })
  assert.deepEqual(parseEnv('=x'), { line: 1 })
  assert.deepEqual(parseEnv('1A=x'), { line: 1 })
  assert.deepEqual(parseEnv('A-B=x'), { line: 1 })
  assert.deepEqual(parseEnv('A B=x'), { line: 1 })
  assert.deepEqual(parseEnv('A=1\n\nB=2\nA=3'), { line: 4 })
})

test('a variable is kept whatever its name means to the language', () => {
  const parsed = parseEnv('__proto__=a\nconstructor=b\ntoString=c')
  assert.ok('env' in parsed)
  assert.deepEqual(Object.entries(parsed.env), [['__proto__', 'a'], ['constructor', 'b'], ['toString', 'c']])
  assert.deepEqual(parseEnv('__proto__=a\n__proto__=b'), { line: 2 })
  assert.deepEqual(parseEnv(envLines(parsed.env)), parsed)
})

test('the stored variables are written as the lines that are read back as they were', () => {
  const env = { XAI_API_KEY: 'k', URL: 'https://example.test/?a=b', EMPTY: '', SPACED: ' x ' }
  assert.equal(envLines(env), 'XAI_API_KEY=k\nURL=https://example.test/?a=b\nEMPTY=\nSPACED= x ')
  assert.deepEqual(parseEnv(envLines(env)), { env })
  assert.equal(envLines({}), '')
})

test('the form shows what the host has stored', () => {
  assert.deepEqual(formOf(agent()), { command: 'agy', args: 'acp', env: '' })
  assert.deepEqual(
    formOf(agent({ command: '/opt/agy/bin/agy', args: ['acp', '--profile', 'my work'], env: { A: '1', B: '2' } })),
    { command: '/opt/agy/bin/agy', args: 'acp --profile "my work"', env: 'A=1\nB=2' },
  )
})

test('a form of defaults stores nothing, and a field that differs is stored', () => {
  assert.deepEqual(launchSettings(agent(), formOf(agent())), { settings: {} })
  assert.deepEqual(launchSettings(agent(), { command: '', args: ' acp ', env: '\n' }), { settings: {} })
  assert.deepEqual(launchSettings(agent(), { command: '  /opt/agy  ', args: 'acp', env: '' }), { settings: { command: '/opt/agy' } })
  assert.deepEqual(launchSettings(agent(), { command: 'agy', args: 'acp --debug', env: '' }), { settings: { args: ['acp', '--debug'] } })
  assert.deepEqual(launchSettings(agent(), { command: 'agy', args: '', env: '' }), { settings: { args: [] } })
  assert.deepEqual(launchSettings(agent(), { command: 'agy', args: 'acp', env: 'A=1' }), { settings: { env: { A: '1' } } })
})

test('saving the form of a changed agent as it is stores the same again', () => {
  // The host replaces everything it stored for the agent, so the form has to say all of it.
  const stored = { command: '/opt/agy', args: ['acp', '--profile', 'my work'], env: { A: '1', B: 'x=y' } }
  const changed = agent({ ...stored, custom: true })
  assert.deepEqual(launchSettings(changed, formOf(changed)), { settings: stored })
})

test('a form that cannot be read says which field is wrong', () => {
  assert.deepEqual(launchSettings(agent(), { command: 'agy', args: 'acp "', env: '' }), { error: 'args' })
  assert.deepEqual(launchSettings(agent(), { command: 'agy', args: 'acp', env: 'A=1\nB' }), { error: 'env', line: 2 })
  assert.deepEqual(launchSettings(agent(), { command: 'agy', args: '"', env: 'B' }), { error: 'args' })
})
