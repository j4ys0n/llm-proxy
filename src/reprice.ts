import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Express, RequestHandler } from 'express'

export function registerRepricing(app: Express, db: DatabaseSync, admin: RequestHandler, amount: string) {
  // Bound the preview by the last committed row, not by clock time. Requests
  // that finish during review must not get swept into the confirmed change.
  const scope = `usage.model=p.model AND usage.model IN (SELECT value FROM json_each(?))
    AND usage.rowid <= ? AND started >= ? AND started < ?
    AND status BETWEEN 200 AND 299 AND cost IS NOT NULL AND ${amount} IS NOT NULL`
  const changed = `(cost IS NOT ${amount} OR json_extract(details,'$.inputRate') IS NOT inputRate
    OR json_extract(details,'$.outputRate') IS NOT outputRate)`
  const summary = db.prepare(`SELECT usage.model, inputRate,outputRate,count(*) AS requests,
    sum(${changed}) AS changes, sum(cost) AS before, sum(${amount}) AS after
    FROM usage JOIN model_prices p ON usage.model=p.model WHERE ${scope}
    GROUP BY usage.model ORDER BY usage.model`)
  const update = db.prepare(`UPDATE usage SET cost=${amount},
    details=json_set(json_remove(json_insert(coalesce(details,'{}'),'$.originalPricing',
      json_object('cost',cost,'inputRate',coalesce(json_extract(details,'$.inputRate'),json_extract(details,'$.ratePerMillion')),
      'outputRate',coalesce(json_extract(details,'$.outputRate'),json_extract(details,'$.ratePerMillion')))),
      '$.ratePerMillion'),'$.inputRate',inputRate,'$.outputRate',outputRate,'$.repricedAt',?)
    FROM model_prices p WHERE ${scope} AND ${changed}`)
  type Preview = {
    session: string
    expires: number
    args: [string, number, number, number]
    rows: ReturnType<typeof summary.all>
  }
  const reviews = new Map<string, Preview>()
  app.post('/api/pricing/reprice/preview', admin, (req, res) => {
    const { models, from = 0, until = Number.MAX_SAFE_INTEGER } = req.body ?? {}
    if (
      !Array.isArray(models) ||
      !models.length ||
      models.some((m) => typeof m !== 'string' || !m.trim() || m.length > 256) ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(until) ||
      from < 0 ||
      until <= from
    )
      return res.status(400).json({ error: 'Choose models and a valid date range.' })
    const cutoff = Number(db.prepare('SELECT max(rowid) AS id FROM usage').get()?.id ?? 0)
    const args: Preview['args'] = [JSON.stringify(models), cutoff, from, until]
    const rows = summary.all(...args)
    const now = Date.now()
    const session = req.cookies.gateway_session
    for (const [id, review] of reviews) if (review.expires <= now || review.session === session) reviews.delete(id)
    const token = randomUUID()
    if (rows.some((r) => Number(r.changes) > 0)) reviews.set(token, { session, expires: now + 600000, args, rows })
    res.json({ rows, token })
  })
  app.post('/api/pricing/reprice/confirm', admin, (req, res) => {
    const token = req.body?.token
    const review = reviews.get(token)
    if (!review || review.session !== req.cookies.gateway_session || review.expires <= Date.now())
      return res.status(409).json({ error: 'Preview expired or already used. Preview again.' })
    reviews.delete(token)
    db.exec('BEGIN IMMEDIATE')
    try {
      const rows = summary.all(...review.args)
      if (JSON.stringify(rows) !== JSON.stringify(review.rows)) {
        db.exec('ROLLBACK')
        return res.status(409).json({ error: 'Usage or prices changed. Preview again before confirming.' })
      }
      const changes = Number(update.run(Date.now(), ...review.args).changes)
      if (changes !== rows.reduce((sum, r) => sum + Number(r.changes), 0)) throw Error('Unexpected repricing count')
      db.exec('COMMIT')
      res.json({ changes })
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  })
}
