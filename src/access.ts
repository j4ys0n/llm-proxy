import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { Express, Response } from 'express'
import { Key } from './store'
import type { Rates } from './pricing'
import { Meter } from './usage'

type Inference = {
  forwarded?: boolean
  model: string
  stream: boolean
  meter?: Meter
  cost?: number
  rates?: Rates | null
  providerId?: number
  upstream?: string
  upstreamStatus?: number
  upstreamMs?: number
  routing?: 'pinned' | 'discovered' | 'fallback'
  responseBytes?: number
  failure?: 'upstream_http' | 'upstream_connection' | 'upstream_stream' | 'endpoint_denied' | 'no_upstream'
}

export function inference(res: Response, model: string, stream: boolean): Inference {
  return (res.locals.inference = { model, stream })
}

function ip(value?: string) {
  if (!value || !isIP(value)) return null
  return value.startsWith('::ffff:') && isIP(value.slice(7)) === 4 ? value.slice(7) : value
}

// Never emit arbitrary request paths, including credentials in legacy URLs.
function endpoint(path: string, route: unknown) {
  if (typeof route === 'string') return route
  if (Array.isArray(route) && route.includes(path)) return path
  if (path.startsWith('/static/assets/')) return '/static/assets/:file'
  return '[unmatched]'
}

export function registerAccess(app: Express, db: DatabaseSync, env: NodeJS.ProcessEnv) {
  const logIPs = env.LOG_CLIENT_IP !== 'false'
  const insert = db.prepare(`INSERT INTO usage
    (keyId,started,duration,model,endpoint,status,input,output,cost,details)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)

  app.use((req, res, next) => {
    const started = Date.now()
    const start = performance.now()
    const path = req.path
    const requestId = randomUUID()
    const peerIp = logIPs ? ip(req.socket.remoteAddress) : null
    // One proxy hop for logging only. Never use this value for authorization.
    const forwarded = req.get('X-Forwarded-For')?.split(',').at(-1)?.trim()
    const clientIp = logIPs ? (ip(forwarded) ?? peerIp) : null
    res.locals.requestId = requestId
    res.setHeader('X-Request-ID', requestId)
    let recorded = false
    function complete(closed: boolean) {
      if (recorded) return
      recorded = true
      const key: Key | undefined = res.locals.key
      const usage: Inference | undefined = res.locals.inference
      const meter = usage?.meter
      const durationMs = Math.round(performance.now() - start)
      const status = closed ? (usage?.failure === 'upstream_stream' ? 502 : 499) : res.statusCode
      const length = res.getHeader('content-length')
      const common = {
        event: 'request',
        timestamp: new Date(started).toISOString(),
        requestId,
        method: req.method,
        endpoint: endpoint(path, req.route?.path),
        status,
        durationMs,
        peerIp,
        clientIp,
        responseBytes: usage?.responseBytes ?? (closed || length === undefined ? null : Number(length)),
        failure:
          usage?.failure ?? res.locals.failure ?? (closed ? 'connection_closed' : status === 404 ? 'unmatched' : null)
      }
      // Keep the storage schema independent of the sparse HTTP log.
      function writeLog(fields: object) {
        console.log(JSON.stringify(fields, (_, value) => value ?? undefined))
      }
      if (!usage || !key) return writeLog(common)
      const inputTokens = meter?.input ?? null
      const outputTokens = meter?.output ?? null
      const totalTokens =
        meter?.total ??
        (inputTokens !== null && outputTokens !== null
          ? inputTokens + outputTokens
          : path === '/v1/embeddings'
            ? inputTokens
            : null)
      if (usage?.rates && status >= 200 && status < 300) {
        const { inputRate, outputRate } = usage.rates
        const output = outputTokens ?? (path === '/v1/embeddings' ? 0 : null)
        if (inputRate === outputRate && totalTokens !== null) usage.cost = (totalTokens * inputRate) / 1e6
        else if (inputTokens !== null && output !== null)
          usage.cost = (inputTokens * inputRate + output * outputRate) / 1e6
      }
      const details = {
        requestId,
        clientIp,
        providerId: usage?.providerId ?? null,
        upstream: usage?.upstream ?? null,
        upstreamStatus: usage?.upstreamStatus ?? null,
        upstreamMs: usage?.upstreamMs ?? null,
        routing: usage?.routing ?? null,
        stream: usage?.stream ?? null,
        failure: common.failure,
        totalTokens,
        ...(usage?.cost != null ? usage.rates : {}),
        cachedTokens: meter?.cached ?? null,
        reasoningTokens: meter?.reasoning ?? null,
        audioSeconds: meter?.seconds ?? null,
        responseBytes: common.responseBytes
      }
      writeLog(
        usage.forwarded
          ? {
              ...common,
              keyId: key.id,
              keyLabel: key.username,
              model: usage.model,
              inputTokens,
              outputTokens,
              costUsd: usage.cost,
              ...details
            }
          : common
      )
      try {
        insert.run(
          key.id,
          started,
          durationMs,
          usage.model,
          path,
          status,
          inputTokens,
          outputTokens,
          usage.cost ?? null,
          JSON.stringify(details)
        )
      } catch {
        console.error(JSON.stringify({ event: 'usage_write_failed', requestId }))
      }
    }
    res.once('finish', () => complete(false))
    res.once('close', () => complete(!res.writableFinished))
    next()
  })
}
