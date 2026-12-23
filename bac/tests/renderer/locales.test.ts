// The texts of these agents' screens: the same in every language of the app, and the ones the
// screens ask for.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import './bridge.ts' // first: it stands in for the app
import { FAILURE_CODES, PERMISSION_MODES } from '../../../renderer/src/bac/agent-session.ts'

const OWN = path.resolve(__dirname, '../../../renderer/src/bac')
const LANGUAGES = ['en', 'zh-TW', 'zh-CN', 'ja']

/** The texts of a language by their full names, as the screens ask for them: "group.name". */
function textsOf(language: string): Map<string, string> {
  const groups = JSON.parse(readFileSync(path.join(OWN, 'locales', `${language}.json`), 'utf8')) as Record<string, Record<string, string>>
  return new Map(Object.entries(groups).flatMap(([group, texts]) =>
    Object.entries(texts).map(([name, text]): [string, string] => [`${group}.${name}`, text])))
}

const valuesIn = (text: string): string[] =>
  [...new Set([...text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map(match => match[1]))].sort()

const english = textsOf('en')
const names = [...english.keys()].sort()

test('the languages of the app are the languages of these texts', () => {
  assert.deepEqual(
    readdirSync(path.join(OWN, 'locales')).sort(),
    readdirSync(path.resolve(OWN, '../locales')).sort(),
  )
  assert.deepEqual(readdirSync(path.join(OWN, 'locales')).sort(), LANGUAGES.map(language => `${language}.json`).sort())
})

test('every language has a text for every name, and for no other', () => {
  for (const language of LANGUAGES) {
    const texts = textsOf(language)
    assert.deepEqual([...texts.keys()].sort(), names, language)
    for (const [name, text] of texts) assert.ok(typeof text === 'string' && text.trim() !== '', `${language} ${name}`)
  }
})

test('a text names the same values in every language', () => {
  for (const language of LANGUAGES) {
    for (const [name, text] of textsOf(language)) {
      assert.deepEqual(valuesIn(text), valuesIn(english.get(name) ?? ''), `${language} ${name}`)
    }
  }
})

test('the screens ask for texts that are there, and every text is asked for', () => {
  const sources = readdirSync(OWN)
    .filter(file => /\.tsx?$/.test(file))
    .map(file => readFileSync(path.join(OWN, file), 'utf8'))
    .join('\n')
  const groups = [...new Set(names.map(name => name.split('.')[0]))]
  const written = [...sources.matchAll(new RegExp(`['"]((?:${groups.join('|')})\\.\\w+)['"]`, 'g'))].map(match => match[1])
  // A name that is put together when the screen is drawn ends in one of a list that is known.
  const puttingTogether = [...new Set([...sources.matchAll(/\bt\(`(\w+)\.\$\{/g)].map(match => match[1]))].sort()
  assert.deepEqual(puttingTogether, ['failure', 'mode'])
  const putTogether = [
    ...FAILURE_CODES.map(code => `failure.${code}`),
    ...PERMISSION_MODES.map(mode => `mode.${mode}`),
  ]
  assert.deepEqual([...new Set([...written, ...putTogether])].sort(), names)
})
