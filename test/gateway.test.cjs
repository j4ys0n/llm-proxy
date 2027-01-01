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

test('access log covers all outcomes once without secrets and correlates usage, forwarded IP and upstream', async (t) => {
  const dir = temp(t)
  const logs = []
  t.mock.method(console, 'log', (line) => logs.push(JSON.parse(line)))
  let upstreamId
  const provider = await listen(
    t,
    createServer((req, res) => {
      upstreamId = req.headers['x-request-id']
      if (req.url.endsWith('/audio/speech')) {
        res.setHeader('Content-Type', 'audio/wav')
        return res.end('test')
      }
      if (req.url.endsWith('transcriptions'))
        return res.end('{"text":"not-for-logs","usage":{"type":"duration","seconds":4}}')
      if (req.url.endsWith('/completions') && !req.url.includes('chat')) {
        res.statusCode = 404
        return res.end('provider-secret-response')
      }
      res.setHeader('Content-Type', 'text/event-stream')
      res.write('data: {"choices":[{"delta":{"content":"not-for-logs"}}]}\n\n')
      res.end(
        'data: {"usage":{"prompt_tokens":12,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":7},"completion_tokens_details":{"reasoning_tokens":2}}}\n\ndata: [DONE]\n\n'
      )
    })
  )
  const env = {
    DATA_DIR: dir,
    START_NGINX: 'false',
    AUTH_USERNAME: 'owner',
    AUTH_PASSWORD: 'password-never-log',
    TARGET_URLS: provider + '|provider-key-never-log'
  }
  const { app, db } = createApp(env)
  t.after(() => db.close())
  const base = await listen(t, createServer(app))
  const key = generateKey()
  const id = addKey(db, key, { username: 'alice', models: ['demo'] })
  const headers = {
    Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json',
    'X-Forwarded-For': '10.1.1.90',
    'X-Request-ID': 'forged',
    Cookie: 'auth=cookie-never-log'
  }
  let session
  async function send(path, body, extra = {}) {
    const count = logs.length
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { ...headers, ...extra }, body })
    if (r.headers.has('set-cookie')) session = r.headers.get('set-cookie').split(';')[0]
    await r.text()
    assert.equal(logs.length, count + 1)
    const log = logs.at(-1)
    assert.equal(log.event, 'request')
    assert.equal(log.requestId, r.headers.get('x-request-id'))
    assert.notEqual(log.requestId, 'forged')
    assert.equal(log.status, r.status)
    assert(!Object.values(log).includes(null))
    if (!log.upstream) {
      const common = [
        'event',
        'timestamp',
        'requestId',
        'method',
        'endpoint',
        'status',
        'durationMs',
        'peerIp',
        'clientIp',
        'responseBytes',
        'failure'
      ]
      assert.deepEqual(
        Object.keys(log).filter((k) => !common.includes(k)),
        []
      )
    }
    return log
  }
  const payload = JSON.stringify({ model: 'demo', stream: true, prompt: 'not-for-logs' })
  const event = await send('/v1/chat/completions?token=query-never-log', payload)
  assert.equal(event.requestId, upstreamId)
  assert.equal(event.keyId, id)
  assert.equal(event.keyLabel, 'alice')
  assert.equal(event.endpoint, '/v1/chat/completions')
  assert.equal(event.routing, 'fallback')
  assert.equal(event.upstream, provider)
  assert.equal(event.upstreamStatus, 200)
  assert.equal(event.totalTokens, 15)
  assert.equal(event.cachedTokens, 7)
  assert.equal(event.reasoningTokens, 2)
  assert.equal(event.stream, true)
  assert.equal(event.clientIp, '10.1.1.90')
  assert.equal(event.peerIp, '127.0.0.1')
  assert(event.responseBytes > 0)
  const { report } = require('../dist/store')
  assert.equal(report(db, 1, id).recent[0].details.requestId, event.requestId)
  const rejected = await send('/v1/completions', payload)
  assert.equal(rejected.failure, 'upstream_http')
  assert.equal(rejected.upstreamStatus, 404)
  assert(!('totalTokens' in rejected))
  assert.equal((await send('/v1/models')).status, 200)
  assert.equal((await send('/v1/models', null, { Authorization: 'Bearer bad-key-never-log' })).status, 401)
  assert.equal((await send('/v1/embeddings', payload)).failure, 'endpoint_disabled')
  assert.equal((await send('/api/keys/path-never-log')).status, 403)
  assert.equal((await send('/unknown/path-never-log')).status, 404)
  assert.equal((await send('/v1/chat/completions', '{')).status, 400)
  assert.equal((await send('/v1/chat/completions', '{"model":"different"}')).status, 403)
  assert.equal(
    (
      await send('/auth/login', JSON.stringify({ username: 'owner', password: env.AUTH_PASSWORD }), {
        'X-Gateway-Admin': '1'
      })
    ).status,
    200
  )
  for (const path of ['/api/endpoints', '/api/analytics', '/api/pricing']) {
    const event = await send(path, null, { Cookie: session, 'X-Gateway-Admin': '1' })
    assert.equal(event.status, 200)
    assert.equal(event.endpoint, path)
    assert(!('upstream' in event))
    assert(!('failure' in event))
  }
  assert.equal(report(db, 1, id).summary[0].requests, 2)
  db.exec("INSERT INTO endpoints VALUES ('/v1/chat/completions',1,0)")
  const denied = await send('/v1/chat/completions', payload)
  assert.equal(denied.failure, 'endpoint_denied')
  assert(!('upstream' in denied))
  assert.equal(report(db, 1, id).summary[0].requests, 3)
  const audio = await send('/v1/audio/speech', JSON.stringify({ model: 'demo' }))
  assert.equal(audio.model, 'demo')
  assert.equal(audio.stream, false)
  assert(!('inputTokens' in audio))
  assert(!('costUsd' in audio))
  db.exec("INSERT INTO model_prices VALUES ('demo',0,0)")
  db.exec('DELETE FROM endpoints')
  assert.equal((await send('/v1/chat/completions', payload)).costUsd, 0)
  assert(!JSON.stringify(logs).includes(key))
  assert.doesNotMatch(JSON.stringify(logs), /never-log|not-for-logs|provider-secret-response|forged/)
})
test('IP logging follows one proxy hop without a configured IP and can be disabled', async (t) => {
  const events = []
  t.mock.method(console, 'log', (line) => events.push(JSON.parse(line)))
  for (const enabled of [true, false]) {
    const { app, db } = createApp({
      DATA_DIR: temp(t),
      AUTH_USERNAME: 'admin',
      AUTH_PASSWORD: 'local-testing-pass',
      START_NGINX: 'false',
      LOG_CLIENT_IP: String(enabled)
    })
    t.after(() => db.close())
    const base = await listen(t, createServer(app))
    for (const [header, expected] of [
      ['192.0.2.17', '192.0.2.17'],
      ['198.51.100.1, 192.0.2.17', '192.0.2.17'],
      ['2001:db8::2', '2001:db8::2'],
      ['::ffff:192.0.2.17', '192.0.2.17'],
      ['198.51.100.1, invalid', '127.0.0.1'],
      [null, '127.0.0.1']
    ]) {
      await fetch(base + '/', { headers: header ? { 'X-Forwarded-For': header } : {} })
      assert.equal(events.at(-1).clientIp, enabled ? expected : undefined)
      assert.equal(events.at(-1).peerIp, enabled ? '127.0.0.1' : undefined)
    }
    // Linux loopback supports different source addresses without interface aliases.
    if (enabled && process.platform === 'linux') {
      for (const localAddress of ['127.0.0.2', '127.0.0.3']) {
        await new Promise((resolve, reject) => {
          require('node:http')
            .get(base + '/', { localAddress, agent: false, headers: { 'X-Forwarded-For': '192.0.2.17' } }, (r) => {
              r.resume()
              r.on('end', resolve)
            })
            .on('error', reject)
        })
        assert.equal(events.at(-1).clientIp, '192.0.2.17')
        assert.equal(events.at(-1).peerIp, localAddress)
      }
    }
  }
})
test('duration-only, zero token and total-only usage remain distinct', () => {
  const audio = new Meter(false)
  audio.write(Buffer.from('{"usage":{"type":"duration","seconds":4}}'))
  audio.consume()
  assert.equal(audio.seconds, 4)
  assert.equal(audio.input, null)
  const total = new Meter(false)
  total.write(Buffer.from('{"usage":{"total_tokens":30,"output_tokens":0}}'))
  total.consume()
  assert.equal(total.total, 30)
  assert.equal(total.output, 0)
})

test('aborted inference is recorded once as 499 and stops the provider stream', async (t) => {
  const dir = temp(t)
  const events = []
  t.mock.method(console, 'log', (line) => events.push(JSON.parse(line)))
  let stopped
  const closed = new Promise((resolve) => {
    stopped = resolve
  })
  const origin = await listen(
    t,
    createServer((req, res) => {
      res.once('close', stopped)
      res.setHeader('Content-Type', 'text/event-stream')
      res.write('data: {"choices":[]}\n\n')
    })
  )
  const { app, db } = createApp({
    DATA_DIR: dir,
    AUTH_USERNAME: 'owner',
    AUTH_PASSWORD: 'test-password',
    TARGET_URLS: origin
  })
  t.after(() => db.close())
  const key = generateKey()
  addKey(db, key, { username: 'cancel-test' })
  const base = await listen(t, createServer(app))
  const r = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: '{"model":"demo","stream":true}'
  })
  const reader = r.body.getReader()
  await reader.read()
  await reader.cancel()
  await Promise.race([
    closed,
    new Promise((_, reject) => setTimeout(() => reject(Error('provider stream is still open')), 3000).unref())
  ])
  assert.equal(events.length, 1)
  assert.equal(events[0].status, 499)
  assert.equal(db.prepare('SELECT status FROM usage').get().status, 499)
})
test('upgrade keeps existing requests readable and migrates only once', (t) => {
  const dir = temp(t)
  const { DatabaseSync } = require('node:sqlite')
  const legacy = new DatabaseSync(join(dir, 'gateway.sqlite'))
  legacy.exec(
    'CREATE TABLE usage(keyId TEXT, started INTEGER, duration INTEGER,model TEXT,endpoint TEXT,status INTEGER,input INTEGER,output INTEGER,cost REAL)'
  )
  legacy
    .prepare('INSERT INTO usage VALUES(?,?,?,?,?,?,?,?,?)')
    .run('legacy', Date.now(), 8, 'test', '/pooling', 200, 12, 0, null)
  legacy.close()
  const db = openStore(dir)
  db.prepare('INSERT INTO keys(id,username,hash) VALUES(?,?,?)').run('legacy', 'user', 'digest')
  db.close()
  const migrated = openStore(dir)
  const result = require('../dist/store').report(migrated, 1, 'legacy')
  assert.equal(result.summary[0].input, 12)
  assert.equal(result.recent[0].details, null)
  migrated.close()
})

test('flat rates survive removal and preserve historical costs, including zero, across all keys', async (t) => {
  const dir = temp(t)
  const origin = await listen(
    t,
    createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'GET') return res.end('{"data":[{"id":"alpha"}]}')
      res.end('{"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10}}')
    })
  )
  const env = { DATA_DIR: dir, AUTH_USERNAME: 'owner', AUTH_PASSWORD: 'testing-price', TARGET_URLS: origin }
  const { app, db, refresh } = createApp(env)
  t.after(() => db.close())
  const base = await listen(t, createServer(app))
  await refresh()
  const headers = { 'X-Gateway-Admin': '1', 'Content-Type': 'application/json' }
  const post = (path, body) => fetch(base + path, { headers, method: 'POST', body: JSON.stringify(body) })
  assert.equal((await post('/api/pricing/save', { rows: [] })).status, 401)
  const login = await post('/auth/login', { username: 'owner', password: env.AUTH_PASSWORD })
  headers.cookie = login.headers.get('set-cookie').split(';')[0]
  const get = async (path) => (await fetch(base + path, { headers })).json()
  const key = generateKey()
  const id = addKey(db, key, { username: 'one' })
  const other = addKey(db, generateKey(), { username: 'two' })
  const infer = async () => {
    const r = await fetch(base + '/v1/chat/completions', {
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: '{"model":"alpha"}',
      method: 'POST'
    })
    assert.equal(r.status, 200)
    await r.json()
  }
  const pair = (inputRate, outputRate = inputRate) => ({ inputRate, outputRate })
  const save = (rate, previous) =>
    post('/api/pricing/save', { rows: [{ model: 'alpha', ...pair(rate), previous: pair(previous) }] })
  const backfill = async (rate, pending, tokens) => {
    const { estimate } = (await get('/api/pricing')).history[0]
    return post('/api/pricing/backfill', { rows: [{ model: 'alpha', ...pair(rate), pending, tokens, estimate }] })
  }
  const costs = () =>
    db
      .prepare('SELECT cost FROM usage ORDER BY rowid')
      .all()
      .map((r) => r.cost)
  await infer()
  const seed = db.prepare(
    "INSERT INTO usage(keyId,model,started,status,input,output,cost,details,endpoint) VALUES (?,'alpha',?,?,?,?,?,?,?)"
  )
  seed.run(other, 1, 200, 5, 0, null, null, '/v1/systemone')
  seed.run(other, 2, 200, null, null, null, '{"totalTokens":20,"requestId":"kept"}', '/v1/completions')
  seed.run(other, 3, 200, null, null, null, '{"audioSeconds":4}', '/v1/audio/transcriptions')
  seed.run(other, 4, 500, 10, 1, null, null, '/v1/completions')
  seed.run(other, 5, 200, 4, 6, 0, null, '/v1/completions')
  seed.run(other, 6, 200, 3, null, null, null, '/v1/embeddings')
  seed.run(other, 7, 200, 5, 0, 0.005, null, '/v1/systemone')
  assert.equal((await save(-1, null)).status, 400)
  assert.equal((await save(0.5, null)).status, 200)
  assert.deepEqual(costs(), [null, null, null, null, null, 0, null, 0.005])
  const stats = await get('/api/pricing')
  assert.equal(stats.history[0].pending, 4)
  assert.equal(stats.history[0].tokens, 38)
  assert.equal(stats.history[0].unmetered, 1)
  assert.equal((await backfill(1, 4, 38)).status, 409)
  assert.equal((await backfill(0.5, 3, 35)).status, 409)
  assert.equal((await (await backfill(0.5, 4, 38)).json()).changes, 4)
  const prior = [0.000005, 0.0000025, 0.00001, null, null, 0, 0.0000015, 0.005]
  assert.deepEqual(costs(), prior)
  const info = JSON.parse(db.prepare('SELECT details FROM usage WHERE started=2').get().details)
  assert.equal(info.requestId, 'kept')
  assert.equal(info.inputRate, 0.5)
  assert.equal(info.outputRate, 0.5)
  assert.ok(info.backfilledAt)
  assert.equal((await save(2, 0.5)).status, 200)
  assert.equal((await save(8, 0.5)).status, 409)
  await infer()
  assert.equal((await (await backfill(2, 0, 0)).json()).changes, 0)
  assert.deepEqual(costs(), [...prior, 0.00002])
  assert.equal((await save(0, 2)).status, 200)
  await infer()
  assert.equal((await save(null, 0)).status, 200)
  await infer()
  const change = async (previous, inputRate, outputRate) =>
    post('/api/pricing/save', { rows: [{ model: 'alpha', previous, inputRate, outputRate }] })
  assert.equal((await change(pair(null), 0.02, null)).status, 400)
  assert.equal((await change(pair(null), 0.02, 0.05)).status, 200)
  await infer()
  assert.equal(costs().at(-1), 0.00000026)
  const history = (await get('/api/pricing')).history[0]
  assert.equal(history.pending, 1)
  assert.equal(history.estimate, 0.00000026)
  assert.equal((await post('/api/pricing/backfill', { rows: [{ ...history, ...pair(0.02, 0.05) }] })).status, 200)
  assert.deepEqual(costs().slice(-2), [0.00000026, 0.00000026])
  assert.equal((await change(pair(0.02, 0.05), null, null)).status, 200)
  await infer()
  await fetch(base + '/api/providers/1', { method: 'DELETE', headers })
  assert.equal((await get('/api/providers')).providers.length, 0)
  assert.equal((await get('/api/pricing')).history[0].pending, 1)
  await save(3, null)
  assert.equal((await backfill(3, 1, 10)).status, 200)
  assert.deepEqual(costs(), [...prior, 0.00002, 0, 0.00000026, 0.00000026, 0.00003])
  const again = openStore(dir)
  assert.deepEqual(require('../dist/pricing').rateFor(again, 'alpha'), pair(3))
  assert.equal(require('../dist/store').report(again, 1, id).summary[0].priced, 6)
  again.close()
})

test('1.10.0 single prices and prior route rates migrate once without repricing requests', (t) => {
  const dir = temp(t)
  const { DatabaseSync } = require('node:sqlite')
  const old = new DatabaseSync(join(dir, 'gateway.sqlite'))
  old.exec(`CREATE TABLE model_prices(model TEXT PRIMARY KEY, rate REAL NOT NULL);
 INSERT INTO model_prices VALUES('flat',0.02);
 CREATE TABLE routes(model TEXT PRIMARY KEY,provider TEXT,input REAL,output REAL);
 INSERT INTO routes VALUES ('flat','old',1,2),('split','old',0.05,0.25);`)
  old.close()
  const { rateFor } = require('../dist/pricing')
  const db = openStore(dir)
  assert.deepEqual(rateFor(db, 'flat'), { inputRate: 0.02, outputRate: 0.02 })
  assert.deepEqual(rateFor(db, 'split'), { inputRate: 0.05, outputRate: 0.25 })
  db.exec("DELETE FROM model_prices WHERE model='split'")
  db.close()
  const reopened = openStore(dir)
  assert.equal(rateFor(reopened, 'split'), null)
  reopened.close()
})

test('repricing requires a fresh session-bound preview, respects dates and preserves original charges', async (t) => {
  const { app, db } = createApp({ DATA_DIR: temp(t), AUTH_USERNAME: 'owner', AUTH_PASSWORD: 'reprice-test-pass' })
  t.after(() => db.close())
  const base = await listen(t, createServer(app))
  const post = (path, body, cookie = '') =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'X-Gateway-Admin': '1', 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body)
    })
  const login = async () =>
    (await post('/auth/login', { username: 'owner', password: 'reprice-test-pass' })).headers
      .get('set-cookie')
      .split(';')[0]
  const session = await login()
  const scope = { models: ['2b', '35b'], from: 100, until: 200 }
  const url = '/api/pricing/reprice/'
  const preview = async () => (await post(url + 'preview', scope, session)).json()
  const confirm = (token, cookie = session) => post(url + 'confirm', { token }, cookie)
  const key = addKey(db, generateKey(), { username: 'test' })
  const revoked = addKey(db, generateKey(), { username: 'revoked' })
  db.prepare('UPDATE keys SET revoked=1 WHERE id=?').run(revoked)
  db.exec("INSERT INTO model_prices VALUES ('2b',0.05,0),('35b',0.10,0),('other',5,5)")
  const add = db.prepare(
    "INSERT INTO usage(keyId,model,started,status,input,output,cost,details,endpoint) VALUES (?,?,?,?,?,?,?,?,'/v1/systemone')"
  )
  const details = JSON.stringify({ requestId: 'abc', inputRate: 0.05, outputRate: 0.15, backfilledAt: 90 })
  add.run(key, '2b', 100, 200, 168, 1, 0.00000855, details)
  add.run(revoked, '35b', 199, 200, 131, 0, 0.00003275, null)
  add.run(key, '2b', 130, 200, 100, 2, 0, null)
  add.run(key, '2b', 120, 200, 100, 2, null, null)
  add.run(key, '2b', 121, 500, 100, 2, 1, null)
  add.run(key, '2b', 99, 200, 100, 2, 1, null)
  add.run(key, '2b', 200, 200, 100, 2, 1, null)
  add.run(key, 'other', 150, 200, 100, 2, 1, null)
  add.run(key, '2b', 150, 200, null, null, 1, '{"totalTokens":10}')
  const history = () => db.prepare('SELECT * FROM usage ORDER BY rowid').all()
  const original = history()
  assert.equal((await post(url + 'preview', scope)).status, 401)
  assert.equal((await post(url + 'preview', { ...scope, until: 100 }, session)).status, 400)
  assert.equal((await post(url + 'preview', { models: [] }, session)).status, 400)
  assert.equal((await confirm('bad')).status, 409)
  const first = await preview()
  assert.deepEqual(
    first.rows.map((r) => [r.model, r.changes]),
    [
      ['2b', 2],
      ['35b', 1]
    ]
  )
  assert.equal(first.rows[1].before, 0.00003275)
  assert.equal(first.rows[1].after, (131 * 0.1) / 1e6)
  assert.deepEqual(original, history())
  assert.equal((await confirm(first.token, await login())).status, 409)
  db.exec("UPDATE model_prices SET inputRate=0.25 WHERE model='35b'")
  assert.equal((await confirm(first.token)).status, 409)
  assert.deepEqual(original, history())
  db.exec("UPDATE model_prices SET inputRate=0.10 WHERE model='35b'")
  const second = await preview()
  add.run(key, '2b', 180, 200, 8, 2, 0.99, null)
  assert.equal((await (await confirm(second.token)).json()).changes, 3)
  assert.equal((await confirm(second.token)).status, 409)
  const updated = history()
  assert.deepEqual(
    updated.slice(0, 3).map((r) => r.cost),
    [(168 * 0.05) / 1e6, (131 * 0.1) / 1e6, 0.000005]
  )
  assert.deepEqual(updated.slice(3, 9), original.slice(3))
  assert.equal(updated[9].cost, 0.99)
  const meta = JSON.parse(updated[0].details)
  assert.equal(meta.outputRate, 0)
  assert.equal(meta.requestId, 'abc')
  assert.equal(meta.backfilledAt, 90)
  assert.ok(meta.repricedAt)
  assert.deepEqual(meta.originalPricing, { cost: 0.00000855, inputRate: 0.05, outputRate: 0.15 })
  assert.equal((await preview()).rows[0].changes, 1)
  db.exec("UPDATE model_prices SET inputRate=0 WHERE model='2b'")
  const last = await preview()
  assert.equal((await confirm(last.token)).status, 200)
  assert.equal(history()[0].cost, 0)
  assert.deepEqual(JSON.parse(history()[0].details).originalPricing, meta.originalPricing)
  assert.ok((await preview()).rows.every((r) => r.changes === 0))
})
