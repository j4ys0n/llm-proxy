const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { chromium } = require('playwright-core')
const { createApp } = require('../dist/app')

test('decimal prices survive individual keystrokes, saving, and reload', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'price-input-'))
  const { app, db } = createApp({
    DATA_DIR: dir,
    COOKIE_SECURE: 'false',
    AUTH_USERNAME: 'owner',
    AUTH_PASSWORD: 'local-test-only',
    TARGET_URLS: 'http://127.0.0.1:1234/v1'
  })
  db.exec(`INSERT INTO keys(id,username,hash) VALUES ('id','user','hash');
    INSERT INTO usage(keyId,model,status,input,output,started) VALUES ('id','model-1',200,8,2,1704110400000)`)
  const server = app.listen(0, '127.0.0.1')
  await require('node:events').once(server, 'listening')
  t.after(() => {
    server.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const field = (name) => page.getByLabel(name, { exact: true })
  const rates = ['0.05', '0.02', '0.10', '0.17', '0.25', '0.0001', '0']
  await page.goto('http://127.0.0.1:' + server.address().port + '/admin')
  await field('Username').fill('owner')
  await field('Password').fill('local-test-only')
  await click('Sign in')
  await click('Pricing')
  for (const [i, value] of rates.entries()) {
    await field('Model ID').fill('model-' + i)
    await click('Add model')
    const input = field('Input rate for model-' + i)
    // A single fill() hides bugs when re-rendering intermediate values such as 0.0.
    await input.pressSequentially(value, { delay: 30 })
    assert.equal(await input.inputValue(), value)
    await field('Output rate for model-' + i).pressSequentially('0.05', { delay: 30 })
  }
  await click('Save rates')
  await page.getByText('7 rates saved', { exact: false }).waitFor()
  await page.reload()
  await click('Pricing')
  for (const [i, value] of rates.entries()) {
    assert.equal(await field('Output rate for model-' + i).inputValue(), '0.05')
    assert.equal(await field('Input rate for model-' + i).inputValue(), String(Number(value)))
  }
  await click('Backfill all eligible (1)')
  await page.getByText('Review backfill · $0.00000026', { exact: true }).waitFor()
  await click('Confirm backfill')
  await page.getByText('Filled in 1 missing cost', { exact: false }).waitFor()
  assert.equal(db.prepare('SELECT cost FROM usage').get().cost, 0.00000026)
  await field('Output rate for model-1').fill('0')
  await click('Save rates')
  await page.getByText('1 rate saved', { exact: false }).waitFor()
  await page.getByRole('checkbox', { name: 'model-1', exact: true }).check()
  await field('From').fill('2023-12-31')
  await field('Through').fill('2024-01-02')
  await click('Preview repricing')
  await page.getByText('1 of 1 eligible requests would change').waitFor()
  await click('Cancel')
  assert.equal(db.prepare('SELECT cost FROM usage').get().cost, 0.00000026)
  await click('Preview repricing')
  await click('Confirm repricing')
  await page.getByText('Repriced 1 historical', { exact: false }).waitFor()
  assert.equal(db.prepare('SELECT cost FROM usage').get().cost, 0.00000016)
  await field('Input rate for model-0').clear()
  await field('Output rate for model-0').clear()
  await click('Save rates')
  await page.getByText('1 rate saved', { exact: false }).waitFor()
  assert.equal(db.prepare('SELECT count(*) n FROM model_prices').get().n, 6)
})
