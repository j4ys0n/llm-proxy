import { Express, RequestHandler } from 'express'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Key, lookup } from '../store'
import { inference } from '../access'
import { rateFor } from '../pricing'
import { Meter } from '../usage'

import { catalog, endpointPolicy, parseInference } from '../endpoints'
import { configureProviders } from '../providers'

export function gateway(
  app: Express,
  db: DatabaseSync,
  targets: string,
  admin: RequestHandler,
  key: Buffer,
  limit: string
) {
  const { providers, refresh } = configureProviders(app, db, targets, admin, key)
  const { allows, guard } = endpointPolicy(app, db, admin)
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
    if (!key) {
      res.locals.failure = 'invalid_api_key'
      return res.sendStatus(401)
    }
    res.locals.key = key
    if (key.rpm) {
      const now = Date.now()
      let w = windows.get(key.id)
      if (!w || w.until <= now) {
        w = { until: now + 60000, count: 0 }
        windows.set(key.id, w)
      }
      if (++w.count > key.rpm) {
        res.locals.failure = 'rate_limit'
        return res.sendStatus(429)
      }
    }
    next()
  }
  app.get('/v1/models', guard, auth, (_, res) => {
    const key: Key = res.locals.key
    const models = new Map(
      providers
        .filter((p) => p.enabled && allows('/v1/models', p.id))
        .flatMap((p) => p.models.map((m) => [m.id, m] as const))
    )
    for (const r of db.prepare('SELECT model,provider FROM routes').all()) {
      const id = String(r.model)
      if (providers.some((p) => p.base === r.provider && p.enabled && allows('/v1/models', p.id)))
        models.set(id, models.get(id) ?? { id })
      else models.delete(id)
    }
    res.json({
      object: 'list',
      data: [...models.values()].filter((m) => !key.models.length || key.models.includes(m.id))
    })
  })
  app.post(
    catalog.filter((e) => e.method === 'POST').map((e) => e.path),
    guard,
    auth,
    parseInference(limit),
    async (req, res) => {
      const key: Key = res.locals.key
      const model = req.body?.model
      if (typeof model !== 'string' || !model.trim() || model.length > 256) return res.sendStatus(400)
      res.locals.model = model
      if (key.models.length && !key.models.includes(model)) {
        res.locals.failure = 'model_denied'
        return res.sendStatus(403)
      }
      if (req.path === '/v1/responses') {
        if (req.body.previous_response_id || req.body.conversation || req.body.background || req.body.store)
          return res.sendStatus(400)
        req.body.store = false
      }
      const info = inference(res, model, req.body?.stream === true)
      const abort = new AbortController()
      res.once('close', () => abort.abort())
      try {
        const route = db.prepare('SELECT * FROM routes WHERE model=?').get(model)
        // Freeze the price before waiting for the provider, even for long streams.
        info.ratePerMillion = rateFor(db, model)
        const active = providers.filter((p) => p.enabled)
        const p = route
          ? active.find((p) => p.base === route.provider)
          : ([...active].reverse().find((p) => p.models.some((m) => m.id === model)) ?? active[0])
        if (!p) {
          info.failure = 'no_upstream'
          return res.sendStatus(503)
        }
        info.routing = route ? 'pinned' : p.models.some((m) => m.id === model) ? 'discovered' : 'fallback'
        info.upstream = new URL(p.base).origin
        info.providerId = p.id

        if (!allows(req.path, p.id)) {
          info.failure = 'endpoint_denied'
          return res.sendStatus(403)
        }
        const url = req.path.startsWith('/v1/') ? p.base + req.path.slice(3) : p.base.replace(/\/v1$/, '') + req.path
        const headers: Record<string, string> = { ...p.headers, 'X-Request-ID': res.locals.requestId }
        if (res.locals.audio) delete headers['Content-Type']
        const sent = performance.now()
        const upstream = await fetch(url, {
          method: 'POST',
          headers,
          body: res.locals.audio ?? JSON.stringify(req.body),
          redirect: 'error',
          signal: abort.signal
        })
        info.upstreamStatus = upstream.status
        info.upstreamMs = Math.round(performance.now() - sent)
        if (!upstream.ok || !upstream.body) {
          info.failure = 'upstream_http'
          await upstream.body?.cancel()
          return res.status(upstream.status).json({ error: 'Provider request failed' })
        }
        const type = upstream.headers.get('content-type') || 'application/json'
        res.set('Content-Security-Policy', "default-src 'none'; sandbox")
        info.stream = type.includes('event-stream')
        const meter = new Meter(info.stream)
        info.meter = meter
        info.responseBytes = 0
        const sourceStream = Readable.fromWeb(upstream.body)
        sourceStream.once('error', () => {
          if (!res.destroyed) info.failure = 'upstream_stream'
        })
        res.status(upstream.status).set('Content-Type', type).set('X-Accel-Buffering', 'no')
        await pipeline(
          sourceStream,
          async function* (source) {
            for await (const chunk of source) {
              info.responseBytes = (info.responseBytes ?? 0) + chunk.length
              if (!type.startsWith('audio/') && !type.startsWith('application/octet-stream')) meter.write(chunk)
              yield chunk
            }
            meter.consume()
            if (
              info.ratePerMillion === null &&
              route &&
              typeof route.input === 'number' &&
              typeof route.output === 'number' &&
              meter.input !== null &&
              meter.output !== null
            )
              info.cost = (meter.input * route.input + meter.output * route.output) / 1000000
          },
          res
        )
      } catch {
        if (!res.destroyed) info.failure = info.upstreamStatus ? 'upstream_stream' : 'upstream_connection'
        if (!res.headersSent && !res.destroyed) res.sendStatus(502)
        else res.destroy()
      }
    }
  )
  return refresh
}
