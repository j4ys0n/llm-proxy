import { Express, RequestHandler } from 'express'
import { DatabaseSync } from 'node:sqlite'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function vault(dir: string) {
  const file = join(dir, 'providers.key')
  if (!existsSync(file)) writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 })
  return readFileSync(file)
}

function address(value: string) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error()
  const url = new URL(value)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[?#|\\\s]/.test(value) ||
    url.hostname === '169.254.169.254' ||
    url.hostname === 'metadata.google.internal'
  )
    throw new Error()
  return url.origin + (url.pathname.replace(/\/+$/, '') || '/v1')
}

function seal(base: string, secret: string, key: Buffer) {
  if (!secret) return ''
  if (typeof secret !== 'string' || !/^\S{1,8192}$/.test(secret)) throw new Error()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(base))
  return Buffer.concat([iv, cipher.update(secret), cipher.final(), cipher.getAuthTag()]).toString('base64')
}

function unlock(base: string, value: string, key: Buffer) {
  if (!value) return ''
  const bytes = Buffer.from(value, 'base64')
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  cipher.setAAD(Buffer.from(base))
  cipher.setAuthTag(bytes.subarray(-16))
  return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString()
}

export function configureProviders(
  app: Express,
  db: DatabaseSync,
  targets: string,
  admin: RequestHandler,
  key: Buffer
) {
  db.exec(`CREATE TABLE IF NOT EXISTS providers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, base TEXT UNIQUE, credential TEXT, enabled INTEGER DEFAULT 1
    ); CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY)`)
  const insert = db.prepare('INSERT INTO providers(base,credential) VALUES (?,?)')
  if (!db.prepare("SELECT 1 FROM settings WHERE name='seeded'").get()) {
    db.exec('BEGIN')
    try {
      for (const raw of targets.split(',').filter((s) => s.trim())) {
        const [value, secret = '', ...rest] = raw.trim().split('|')
        if (rest.length) throw new Error()
        const base = address(value)
        insert.run(base, seal(base, secret, key))
      }
      db.exec("INSERT INTO settings VALUES ('seeded'); COMMIT")
    } catch {
      db.exec('ROLLBACK')
      throw new Error('Check TARGET_URLS for invalid or duplicate servers')
    }
  }

  function load() {
    return db
      .prepare('SELECT * FROM providers ORDER BY id')
      .all()
      .map((row) => {
        const base = String(row.base)
        const secret = unlock(base, String(row.credential), key)
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        if (secret) headers.Authorization = 'Bearer ' + secret
        return {
          id: Number(row.id),
          base,
          headers,
          enabled: !!row.enabled,
          hasKey: !!secret,
          models: [] as { id: string }[],
          status: 'Unchecked'
        }
      })
  }
  const providers = load()
  type Provider = (typeof providers)[number]
  async function check(p: Provider) {
    try {
      const r = await fetch(p.base + '/models', {
        headers: p.headers,
        redirect: 'error',
        signal: AbortSignal.timeout(10000)
      })
      if (!r.ok) {
        await r.body?.cancel()
        p.status = 'HTTP ' + r.status
        return
      }
      const body = (await r.json()) as { data: { id: string }[] }
      p.models = body.data.filter((m) => typeof m?.id === 'string')
      p.status = 'Connected'
    } catch {
      p.status = 'Discovery failed'
    }
  }
  async function refresh() {
    await Promise.all(providers.filter((p) => p.enabled).map(check))
  }
  function reload() {
    const updated = load().map(
      (p) =>
        providers.find(
          (old) =>
            old.id === p.id &&
            old.base === p.base &&
            old.enabled === p.enabled &&
            old.headers.Authorization === p.headers.Authorization
        ) ?? p
    )
    providers.splice(0, providers.length, ...updated)
    void refresh()
  }
  app.get('/api/providers', admin, (_, res) =>
    res.json({
      providers: providers.map(({ id, base, enabled, hasKey, models, status }) => ({
        id,
        base,
        enabled,
        hasKey,
        models: models.map((m) => m.id),
        status
      })),
      routes: db.prepare('SELECT * FROM routes ORDER BY model').all()
    })
  )
  app.post('/api/providers', admin, (req, res) => {
    try {
      const { id, secret, clear, enabled } = req.body
      const base = address(req.body.base)
      const old = providers.find((p) => p.id === id)
      if (id !== undefined && !old) return res.sendStatus(404)
      if (old) {
        if (old.base !== base && old.hasKey && !secret && !clear)
          return res.status(400).json({ error: 'Re-enter or clear the credential when changing the URL.' })
        const value = seal(base, clear ? '' : secret || old.headers.Authorization?.slice(7) || '', key)
        db.exec('BEGIN')
        try {
          db.prepare('UPDATE providers SET base=?, credential=?,enabled=? WHERE id=?').run(
            base,
            value,
            Number(enabled ?? old.enabled),
            id
          )
          db.prepare('UPDATE routes SET provider=? WHERE provider=?').run(base, old.base)
          db.exec('COMMIT')
        } catch (e) {
          db.exec('ROLLBACK')
          throw e
        }
      } else insert.run(base, seal(base, secret ?? '', key))
      reload()
      res.sendStatus(204)
    } catch {
      res.status(400).json({ error: 'Check the server URL and credential. Each URL must be unique.' })
    }
  })
  app.post('/api/providers/:id/test', admin, async (req, res) => {
    const p = providers.find((p) => p.id === Number(req.params.id))
    if (!p) return res.sendStatus(404)
    await check(p)
    res.json({ status: p.status })
  })
  app.delete('/api/providers/:id', admin, (req, res) => {
    const p = providers.find((p) => p.id === Number(req.params.id))
    if (!p) return res.sendStatus(404)
    if (db.prepare('SELECT 1 FROM routes WHERE provider=?').get(p.base))
      return res.status(409).json({ error: 'Reassign or remove the routes for this server first.' })
    db.prepare('DELETE FROM providers WHERE id=?').run(p.id)
    reload()
    res.sendStatus(204)
  })
  return { providers, refresh }
}
