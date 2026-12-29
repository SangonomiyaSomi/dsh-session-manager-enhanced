import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

// These are the locale ids shipped by @deepseek-ai/dsh-client-locale.
const LOCALES = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']

test('plugin metadata is localized for every DSH built-in locale', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(packageJson.exports['./locale/*.json'], './locale/*.json')
  assert.ok(packageJson.files.includes('locale'))

  const titles = new Set()
  for (const locale of LOCALES) {
    const raw = await readFile(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8')
    assert.equal(raw.includes('\u200b'), false, `${locale} must not contain a zero-width space`)
    assert.equal(raw.includes('\ufeff'), false, `${locale} must not contain a BOM`)
    const resource = JSON.parse(raw)
    assert.equal(typeof resource.meta.title, 'string', `${locale} title`)
    assert.equal(typeof resource.meta.description, 'string', `${locale} description`)
    assert.ok(resource.meta.title.trim().length > 0, `${locale} has a non-empty title`)
    assert.ok(resource.meta.description.trim().length >= 80, `${locale} has a useful description`)
    titles.add(resource.meta.title)
  }
  assert.equal(titles.size, LOCALES.length, 'each locale has its own localized title')
})
