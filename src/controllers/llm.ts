import { Express, RequestHandler } from 'express'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Key, lookup } from '../store'
import { Meter } from '../usage'

import { configureProviders } from '../providers'

export function gateway(app: Express, db: DatabaseSync, targets: string, admin: RequestHandler, key: Buffer) {
  const { providers, refresh } = configureProviders(app, db, targets, admin, key)
  app.post('/api/routes', admin, (req, res) => {
    const { model, provider: base, input = null, output = null, remove } = req.body
    if (typeof model !== 'string' || !model.trim() || model.length > 256) return res.sendStatus(400)
    if (remove) db.prepare('DELETE FROM routes WHERE model=?').run(model)
    else {
      if (
        !providers.some((p) => p.base === base) ||
        [input, output].some((n) => n !== null && (!Number.isFinite(n) || n < 0))
      )
        return res.sendStatus(400)
      db.prepare('INSERT OR REPLACE INTO routes VALUES (?,?,?,?)').run(model, base, input, output)
    }
    res.sendStatus(204)
  })

  // Keep limits local to this single-process deployment.
  const windows = new Map<string, { until: number; count: number }>()
  const auth: RequestHandler = (req, res, next) => {
    const secret = req.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    const key = secret && lookup(db, secret)
    if (!key) return res.sendStatus(401)
    if (key.rpm) {
      const now = Date.now()
      let w = windows.get(key.id)
      if (!w || w.until <= now) {
        w = { until: now + 60000, count: 0 }
        windows.set(key.id, w)
      }
      if (++w.count > key.rpm) return res.sendStatus(429)
    }
    res.locals.key = key
    next()
  }
  app.get('/v1/models', auth, (_, res) => {
    const key: Key = res.locals.key
    const models = new Map(providers.filter((p) => p.enabled).flatMap((p) => p.models.map((m) => [m.id, m] as const)))
    for (const r of db.prepare('SELECT model,provider FROM routes').all()) {
      const id = String(r.model)
      if (providers.some((p) => p.base === r.provider && p.enabled)) models.set(id, models.get(id) ?? { id })
      else models.delete(id)
    }
    res.json({
      object: 'list',
      data: [...models.values()].filter((m) => !key.models.length || key.models.includes(m.id))
    })
  })
  app.post('/v1/*', auth, async (req, res) => {
    const key: Key = res.locals.key
    const model = req.body?.model
    if (typeof model !== 'string' || !model.trim() || model.length > 256 || !/^\/v1\/[a-zA-Z0-9_/-]+$/.test(req.path))
      return res.sendStatus(400)
    if (key.models.length && !key.models.includes(model)) return res.sendStatus(403)
    const started = Date.now()
    const abort = new AbortController()
    let meter = new Meter(false)
    let price: number | null = null
    let recorded = false
    function record(status: number) {
      if (recorded) return
      recorded = true
      try {
        db.prepare('INSERT INTO usage VALUES (?,?,?,?,?,?,?,?,?)').run(
          key.id,
          started,
          Date.now() - started,
          model,
          req.path,
          status,
          meter.input,
          meter.output,
          price
        )
      } catch {
        console.error('Failed to persist request metrics')
      }
    }
    res.once('finish', () => record(res.statusCode))
    res.once('close', () => {
      abort.abort()
      record(499)
    })
    try {
      const route = db.prepare('SELECT * FROM routes WHERE model=?').get(model)
      const active = providers.filter((p) => p.enabled)
      const p = route
        ? active.find((p) => p.base === route.provider)
        : ([...active].reverse().find((p) => p.models.some((m) => m.id === model)) ?? active[0])
      if (!p) return res.sendStatus(503)
      const upstream = await fetch(p.base + req.path.slice(3), {
        method: 'POST',
        headers: p.headers,
        body: JSON.stringify(req.body),
        redirect: 'error',
        signal: abort.signal
      })
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel()
        return res.status(upstream.status).json({ error: 'Provider request failed' })
      }
      const type = upstream.headers.get('content-type') || 'application/json'
      res.set('Content-Security-Policy', "default-src 'none'; sandbox")
      meter = new Meter(type.includes('event-stream'))
      res.status(upstream.status).set('Content-Type', type).set('X-Accel-Buffering', 'no')
      await pipeline(
        Readable.fromWeb(upstream.body),
        async function* (source) {
          for await (const chunk of source) {
            meter.write(chunk)
            yield chunk
          }
          meter.consume()
          if (
            route &&
            typeof route.input === 'number' &&
            typeof route.output === 'number' &&
            meter.input !== null &&
            meter.output !== null
          )
            price = (meter.input * route.input + meter.output * route.output) / 1000000
        },
        res
      )
    } catch {
      if (!res.headersSent && !res.destroyed) res.sendStatus(502)
      else res.destroy()
    }
  })
  return refresh
}
