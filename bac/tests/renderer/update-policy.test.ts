import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { agentCalls, bridge } from './bridge.ts'
import i18next from '../../../renderer/src/i18n.ts'
import { updatesWithheld } from '../../../renderer/src/bac/agents.ts'
import { UpdateContent, UpdateSection } from '../../../renderer/src/bac/UpdateSection.tsx'

const controls = createElement('div', null, createElement('select'), createElement('button', null, 'Check now'))
const render = (withheld: boolean) => renderToStaticMarkup(createElement(UpdateContent, { withheld }, controls))

test('the update controls stay hidden until the desktop answers', () => {
  assert.equal(renderToStaticMarkup(createElement(UpdateSection, null, controls)), '')
})

test('only an explicit release of the restriction restores the original controls', async () => {
  bridge.answer('bac_agents', null)
  assert.equal(render(await updatesWithheld()), renderToStaticMarkup(controls))
  assert.equal(agentCalls('updatePolicy').length, 1)
})

for (const [language, note] of [
  ['en', 'This build does not update itself. It is not an official Better Agent Terminal release, and installing an official release over it would remove what this build adds. Get a newer build from where you got this one.'],
  ['zh-TW', '這個版本不會自行更新。它不是 Better Agent Terminal 的官方發行版；以官方版覆蓋安裝會移除這個版本新增的功能。請從取得這個版本的地方取得新版。'],
]) {
  test(`withheld updates show only the explanation in ${language}`, async () => {
    await i18next.changeLanguage(language)
    bridge.answer('bac_agents', 'unofficial build')
    const withheld = await updatesWithheld()
    const about = renderToStaticMarkup(createElement(UpdateContent, { withheld }))
    assert.equal(about, `<p class="about-description">${note}</p>`)
    assert.equal(render(withheld), about)
  })
}

test('About shows the note and Settings puts all update controls inside the conditional', () => {
  const panel = (name: string) => readFileSync(path.resolve(__dirname, '../../../renderer/src/components', name), 'utf8')
  assert.match(panel('AboutPanel.tsx'), /<UpdateSection \/>/)
  const settings = panel('SettingsPanel.tsx')
  const section = settings.split("t('settings.updates')")[1].split("t('settings.shell')")[0]
  const wrapped = section.match(/<UpdateSection>([\s\S]+?)<\/UpdateSection>/)?.[1] ?? ''
  for (const control of ['settings.autoUpdateEnabled', 'settings.updateChannel', 'checkUpdatesNow()', 'settings.updateUpToDate']) {
    assert.ok(wrapped.includes(control), control)
  }
})
