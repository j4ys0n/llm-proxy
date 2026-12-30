const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, readFileSync, readdirSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { createServer } = require('node:http')
const { spawnSync } = require('node:child_process')
const { createApp } = require('../dist/app')
const { Meter } = require('../dist/usage')
const { openStore, lookup, addKey, generateKey } = require('../dist/store')
const { randomBytes } = require('node:crypto')

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function listen(t, server) {
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return 'http://127.0.0.1:' + server.address().port
}

test('setup requires a one-time code and persists the administrator and imported key', async (t) => {
  const dir = temp(t)
  const env = { DATA_DIR: dir, AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'secure_password' }
  let code
  const log = console.log
  const start = async () => {
    console.log = (line) => {
      if (line.startsWith('One-time admin')) code = line.split(' ').at(-1)
    }
    let instance
    try {
      instance = createApp(env)
    } finally {
      console.log = log
    }
    t.after(() => instance.db.close())
    return listen(t, createServer(instance.app))
  }
  let base = await start()
  assert.ok(code)
  const post = (path, body, cookie = '') =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'X-Gateway-Admin': '1', 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body)
    })
  const login = { username: 'owner', password: randomBytes(24).toString('hex') }
  assert.equal((await post('/auth/login', { username: 'admin', password: env.AUTH_PASSWORD })).status, 401)
  assert.equal((await post('/auth/setup', { ...login, code: 'wrong' })).status, 403)
  const created = await post('/auth/setup', { ...login, code })
  assert.equal(created.status, 200)
  assert.equal((await post('/auth/setup', { ...login, code })).status, 409)
  const cookie = created.headers.get('set-cookie').split(';')[0]
  const token = generateKey()
  const payload = {
    username: 'personal',
    hash: require('node:crypto').createHash('sha256').update(token).digest('hex')
  }
  assert.equal((await post('/api/keys/import', payload)).status, 401)
  assert.equal((await post('/api/keys/import', { ...payload, hash: 'bad' }, cookie)).status, 400)
  const imported = await post('/api/keys/import', payload, cookie)
  assert.equal(imported.status, 201)
  assert.deepEqual(Object.keys(await imported.json()), ['id'])
  assert.equal((await post('/api/keys/import', payload, cookie)).status, 400)
  code = null
  base = await start()
  assert.equal(code, null)
  assert.equal((await post('/auth/login', login)).status, 200)
  assert.equal((await post('/auth/login', { ...login, password: 'wrong' })).status, 401)
  for (const [value, status] of [
    [token, 200],
    [payload.hash, 401]
  ]) {
    assert.equal((await fetch(base + '/v1/models', { headers: { Authorization: 'Bearer ' + value } })).status, status)
  }
})
test('file persistence, unique hashes and expiration', (t) => {
  const dir = temp(t)
  const db = openStore(dir)
  const key = generateKey()
  const id = addKey(db, key, { username: 'test' })
  assert.throws(() => addKey(db, key, { username: 'test' }))
  assert.throws(() => addKey(db, generateKey(), { username: '  ' }))
  assert.throws(() => addKey(db, generateKey(), { username: 'a', rpm: -1 }))
  assert.throws(() => addKey(db, generateKey(), { username: 'a', expires: Date.now() - 1 }))
  db.close()
  const again = openStore(dir)
  assert.equal(lookup(again, key).id, id)
  again.prepare('UPDATE keys SET expires=1').run()
  assert.equal(lookup(again, key), undefined)
  again.close()
  assert(!readFileSync(join(dir, 'gateway.sqlite')).includes(key))
})
test('fragmented SSE with usage and missing usage', () => {
  const m = new Meter(true)
  for (const byte of Buffer.from(
    'data: {"response":{"usage":{"input_tokens":7,"output_tokens":3}}}\r\n\r\ndata: [DONE]\n'
  ))
    m.write(Buffer.from([byte]))
  assert.equal(m.input, 7)
  assert.equal(m.output, 3)
  assert.equal(new Meter(false).input, null)
})

test('admin, import, routing, billing and live revocation', async (t) => {
  const dir = temp(t)
  let headers,
    path,
    streaming = false
  const upstream = await listen(
    t,
    createServer((req, res) => {
      headers = req.headers
      path = req.url
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'alpha' }, { id: 'beta' }] }))
      if (req.url.endsWith('/completions') && !req.url.includes('/chat/')) {
        res.statusCode = 429
        return res.end('private')
      }
      if (streaming) {
        res.setHeader('Content-Type', 'text/event-stream')
        return res.end('data: {"usage":{"prompt_tokens":10,"completion_tokens":4}}\n\ndata: [DONE]\n\n')
      }
      res.end('{"usage":{"prompt_tokens":10,"completion_tokens":4}}')
    })
  )
  const password = randomBytes(20).toString('hex')
  const settings = {
    AUTH_USERNAME: 'operator',
    AUTH_PASSWORD: password,
    DATA_DIR: dir,
    COOKIE_SECURE: 'false',
    TARGET_URLS: upstream + '/custom'
  }
  const { app, refresh, db } = createApp(settings)
  t.after(() => db.close())
  await refresh()
  const base = await listen(t, createServer(app))
  let cookie = ''
  async function call(url, status, body, token, method = body ? 'POST' : 'GET') {
    const r = await fetch(base + url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Gateway-Admin': '1',
        cookie,
        ...(token ? { Authorization: 'Bearer ' + token } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    })
    assert.equal(r.status, status, url)
    if (r.headers.has('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0]
    return r.headers.get('content-type')?.includes('application/json') ? r.json() : r.text()
  }
  const legacy = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VybmFtZSI6InRlc3QifQ.' + randomBytes(32).toString('base64url')
  await call('/v1/models', 401, null, legacy)
  const result = spawnSync(process.execPath, ['dist/import-key.js', 'old'], { env: { DATA_DIR: dir }, input: legacy })
  assert.equal(result.status, 0)
  assert(!result.stdout.includes(legacy))
  await call('/v1/models', 200, null, legacy)
  await call('/v1/models', 401, null, legacy + 'x')
  await call('/api/keys', 401, null, legacy)
  await call('/auth/token', 404, {})
  await call('/auth/login', 401, { username: 'operator', password: 'wrong' })
  await call('/auth/login', 200, { username: 'operator', password })
  await call('/v1/models', 401)
  const { id, key } = await call('/api/keys', 201, { username: 'alice', models: ['alpha'] })
  const second = await call('/api/keys', 201, { username: 'alice', rpm: 1 })
  assert(!JSON.stringify(await call('/api/keys', 200)).includes(key))
  await call('/v1/models', 200, null, second.key)
  await call('/v1/models', 429, null, second.key)
  assert.equal((await call('/v1/models', 200, null, key)).data.length, 1)
  await call('/v1/chat/completions', 403, { model: 'beta' }, key)
  await call('/v1/chat/completions', 200, { model: 'alpha' }, legacy)
  assert.equal(path, '/custom/chat/completions')
  assert(!headers.authorization && !headers.cookie)
  const secret = randomBytes(24).toString('hex')
  await call('/api/providers', 204, { base: upstream, secret })
  const data = await call('/api/providers', 200)
  assert(!JSON.stringify(data).includes(secret))
  const p = data.providers[1]
  await call('/api/providers/' + p.id + '/test', 200, {})
  await call('/api/providers', 400, { id: p.id, base: upstream + '/other' })
  await call('/api/routes', 204, { model: 'alpha', provider: p.base, input: 1, output: 2 })
  await call('/api/providers/' + p.id, 409, null, null, 'DELETE')
  await call('/v1/chat/completions', 200, { model: 'alpha' }, key)
  assert.equal(path, '/v1/chat/completions')
  assert.equal(headers.authorization, 'Bearer ' + secret)
  assert(!headers.cookie)
  streaming = true
  assert.match(await call('/v1/chat/completions', 200, { model: 'alpha', stream: true }, key), /DONE/)
  streaming = false
  await call('/v1/completions', 429, { model: 'alpha' }, key)
  const { summary } = await call('/api/analytics?id=' + id, 200)
  assert.equal(summary[0].requests, 3)
  assert.equal(summary[0].errors, 1)
  assert.equal(summary[0].input, 20)
  assert.equal(summary[0].cost, 0.000036)
  await call('/api/analytics?days=-1', 400)
  await call('/api/providers', 204, { id: p.id, base: p.base, secret: 'replacement' })
  await call('/v1/chat/completions', 200, { model: 'alpha' }, key)
  assert.equal(headers.authorization, 'Bearer replacement')
  await call('/api/providers', 204, { id: p.id, base: upstream + '/moved', clear: true })
  await call('/v1/chat/completions', 200, { model: 'alpha' }, key)
  assert.equal(path, '/moved/chat/completions')
  assert(!headers.authorization)
  await call('/api/providers', 204, { id: p.id, base: upstream + '/moved', enabled: false })
  await call('/v1/chat/completions', 503, { model: 'alpha' }, key)
  await call('/api/keys/' + id, 204, null, null, 'DELETE')
  await call('/v1/models', 401, null, key)
  await call('/api/routes', 204, { model: 'alpha', remove: true })
  await call('/api/providers/' + data.providers[0].id, 204, null, null, 'DELETE')
  const session = cookie
  await call('/auth/logout', 204, {})
  cookie = session
  await call('/api/keys', 401)
  const restart = createApp(settings)
  assert.equal(restart.db.prepare('SELECT count(*) n FROM providers').get().n, 1)
  restart.db.close()
  for (const file of readdirSync(dir)) assert(!readFileSync(join(dir, file)).includes(secret))
})

test('the entrypoint reads mounted credentials before registering auth', async (t) => {
  const dir = temp(t)
  const { writeFileSync } = require('node:fs')
  const { spawn } = require('node:child_process')
  const { once } = require('node:events')
  const password = randomBytes(24).toString('hex')
  writeFileSync(
    join(dir, '.env'),
    ['AUTH_USERNAME=mounted', 'AUTH_PASSWORD=' + password, 'START_NGINX=false', 'PORT=0'].join('\n')
  )
  const child = spawn(process.execPath, [require.resolve('../dist/index')], {
    cwd: dir,
    env: {},
    stdio: ['ignore', 'pipe', 'inherit']
  })
  t.after(() => child.kill())
  const output = await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => {
      throw Error('startup failed')
    })
  ])
  const port = String(output[0]).match(/port (\d+)/)[1]
  const base = 'http://127.0.0.1:' + port
  const login = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Admin': '1' },
    body: JSON.stringify({ username: 'mounted', password })
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /Secure/)
  assert.match(cookie, /SameSite=Strict/)
  assert.equal((await fetch(base + '/api/keys', { headers: { cookie } })).status, 403)
})

test('endpoint permissions, unversioned routing, speech output and multipart input', async (t) => {
  const dir = temp(t)
  let last,
    calls = 0
  const sound = Buffer.from([0, 255, 19, 0, 200])
  const origin = await listen(
    t,
    createServer(async (req, res) => {
      if (req.method === 'GET') return res.end('{"data":[{"id":"voice"}]}')
      calls++
      last = req.url
      if (last === '/v1/audio/speech') {
        res.setHeader('Content-Type', 'audio/wav')
        return res.end(sound)
      }
      if (last.startsWith('/v1/audio/')) {
        const body = await new Response(req, { headers: req.headers }).formData()
        assert.deepEqual(Buffer.from(await body.get('file').arrayBuffer()), sound)
        assert.equal(body.get('model'), 'voice')
        assert.equal(body.get('language'), 'en')
        assert.equal(req.headers.authorization, 'Bearer provider')
        assert(!req.headers.cookie)
      }
      res.end('ok')
    })
  )
  const password = randomBytes(24).toString('hex')
  const env = { DATA_DIR: dir, TARGET_URLS: origin + '/v1|provider', AUTH_USERNAME: 'owner', AUTH_PASSWORD: password }
  const { app, db, refresh } = createApp(env)
  t.after(() => db.close())
  await refresh()
  const url = await listen(t, createServer(app))
  const key = generateKey()
  addKey(db, key, { username: 'tester', models: ['voice'] })
  const headers = { 'Content-Type': 'application/json', 'X-Gateway-Admin': '1' }
  const post = (path, data, h) => fetch(url + path, { method: 'POST', headers: h, body: JSON.stringify(data) })
  const login = await post('/auth/login', { username: 'owner', password }, headers)
  const admin = { ...headers, cookie: login.headers.get('set-cookie').split(';')[0] }
  const client = { ...headers, Authorization: 'Bearer ' + key }
  const send = (path, data = { model: 'voice' }) => post(path, data, client)
  const policy = (path, enabled, scope = 0) => post('/api/endpoints', { path, enabled, scope }, admin)
  const settings = await (await fetch(url + '/api/endpoints', { headers: admin })).json()
  assert.equal(settings.filter((e) => e.enabled).length, 6)
  assert.equal((await post('/api/endpoints', { path: '/pooling', enabled: true }, client)).status, 401)
  for (const path of [
    '/v1/responses/id/cancel',
    '/v1/completions/render',
    '/metrics',
    '/scale_elastic_ep',
    '/v1/other',
    '/invocations'
  ]) {
    assert.equal((await send(path)).status, 404)
    assert.equal((await policy(path, true)).status, 400)
  }
  assert.equal((await send('/pooling')).status, 404)
  assert.equal((await send('/v1/models')).status, 404)
  assert.equal((await fetch(url + '/v1/models', { method: 'HEAD', headers: client })).status, 404)
  assert.equal((await send('/v1/chat/completions/')).status, 404)
  assert.equal((await policy('/pooling', true)).status, 204)
  assert.equal((await post('/pooling', { model: 'voice' }, headers)).status, 401)
  assert.equal((await send('/pooling')).status, 200)
  assert.equal(last, '/pooling')
  assert.equal((await policy('/pooling', false, 1)).status, 204)
  assert.equal((await send('/pooling')).status, 403)
  assert.equal((await policy('/v1/models', false)).status, 204)
  assert.equal((await fetch(url + '/v1/models', { headers: client })).status, 404)
  await policy('/v1/responses', true)
  assert.equal((await send('/v1/responses', { model: 'voice', previous_response_id: 'x' })).status, 400)
  const tts = await send('/v1/audio/speech')
  assert.equal(tts.headers.get('content-type'), 'audio/wav')
  assert.deepEqual(Buffer.from(await tts.arrayBuffer()), sound)
  const form = new FormData()
  form.set('language', 'en')
  form.set('file', new Blob([sound], { type: 'audio/wav' }), 'speech.wav')
  form.set('model', 'voice')
  const upload = (path) =>
    fetch(url + path, { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: form })
  for (const path of ['/v1/audio/transcriptions', '/v1/audio/translations']) {
    assert.equal((await upload(path)).status, 200)
    assert.equal(last, path)
  }
  form.set('model', 'other')
  assert.equal((await upload('/v1/audio/transcriptions')).status, 403)
  form.append('model', 'voice')
  assert.equal((await upload('/v1/audio/transcriptions')).status, 400)
  assert.equal(calls, 4)
  const restart = createApp(env)
  t.after(() => restart.db.close())
  const second = await listen(t, createServer(restart.app))
  assert.equal((await fetch(second + '/v1/models', { headers: client })).status, 404)
  assert.equal(
    (await fetch(second + '/pooling', { method: 'POST', headers: client, body: '{"model":"voice"}' })).status,
    403
  )
})
