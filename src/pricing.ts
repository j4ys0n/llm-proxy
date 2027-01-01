import { registerRepricing } from './reprice'
import { DatabaseSync } from 'node:sqlite'
import { Express, RequestHandler } from 'express'

const outputSQL = "coalesce(output, CASE WHEN endpoint='/v1/embeddings' THEN 0 END)"
export const tokensSQL = `coalesce(json_extract(details,'$.totalTokens'),input + ${outputSQL})`
const eligible = 'status BETWEEN 200 AND 299 AND cost IS NULL'
const amount = `(CASE WHEN inputRate=outputRate THEN (${tokensSQL})*inputRate
  ELSE input*inputRate + ${outputSQL}*outputRate END)/1000000.0`

export type Rates = { inputRate: number; outputRate: number }
export function rateFor(db: DatabaseSync, model: string): Rates | null {
  const row = db.prepare('SELECT inputRate,outputRate FROM model_prices WHERE model=?').get(model)
  return row ? { inputRate: Number(row.inputRate), outputRate: Number(row.outputRate) } : null
}

function validRate(rate: unknown) {
  return typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 1e9
}
function validPair(r: Rates) {
  return r && ((r.inputRate === null && r.outputRate === null) || (validRate(r.inputRate) && validRate(r.outputRate)))
}

export function pricing(app: Express, db: DatabaseSync, admin: RequestHandler) {
  registerRepricing(app, db, admin, amount)
  // A total alone is sufficient only when both rates are the same.
  const summary = `SELECT usage.model, count(*) requests,
    count(CASE WHEN ${eligible} THEN billable END) pending,
    coalesce(sum(CASE WHEN ${eligible} AND billable IS NOT NULL THEN ${tokensSQL} END),0) tokens,
    coalesce(sum(CASE WHEN ${eligible} THEN billable END),0) estimate,
    count(CASE WHEN ${eligible} AND billable IS NULL THEN 1 END) unmetered
    FROM (SELECT u.*, CASE WHEN p.model IS NULL THEN (${tokensSQL})*0 ELSE ${amount} END billable
      FROM usage u LEFT JOIN model_prices p ON u.model=p.model) usage`
  const pending = db.prepare(summary + ' WHERE usage.model=? GROUP BY usage.model')
  const fill = db.prepare(`UPDATE usage SET cost=${amount},
    details=json_set(coalesce(details,'{}'),'$.inputRate',inputRate,'$.outputRate',outputRate,
      '$.backfilledAt',?,'$.totalTokens',${tokensSQL})
    FROM model_prices p WHERE usage.model=p.model AND usage.model=? AND ${eligible} AND ${amount} IS NOT NULL`)

  app.get('/api/pricing', admin, (_, res) => {
    const prices = db.prepare('SELECT model,inputRate,outputRate FROM model_prices').all()
    const history = db.prepare(summary + ' GROUP BY usage.model').all()
    res.json({ prices, history })
  })
  app.post('/api/pricing/:action', admin, (req, res) => {
    const rows = req.body?.rows
    const action = req.params.action
    if (
      !['save', 'backfill'].includes(action) ||
      !Array.isArray(rows) ||
      !rows.length ||
      rows.some(
        (r) =>
          typeof r?.model !== 'string' ||
          !r.model.trim() ||
          r.model.length > 256 ||
          !validPair(r) ||
          (action === 'save' ? !validPair(r.previous) : r.inputRate === null)
      ) ||
      new Set(rows.map((r) => r.model)).size !== rows.length
    )
      return res.status(400).json({ error: 'Enter both rates, using zero for a free direction, or clear both.' })
    let changes = 0
    const now = Date.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        const current = rateFor(db, row.model)
        const expected = action === 'save' ? row.previous : row
        const preview = action === 'backfill' ? pending.get(row.model) : null
        if (
          (current?.inputRate ?? null) !== expected.inputRate ||
          (current?.outputRate ?? null) !== expected.outputRate ||
          (action === 'backfill' &&
            (!preview ||
              preview.pending !== row.pending ||
              preview.tokens !== row.tokens ||
              preview.estimate !== row.estimate))
        ) {
          db.exec('ROLLBACK')
          return res.status(409).json({ error: 'Rates or usage changed. Refresh Pricing and review again.' })
        }
        if (action === 'backfill') changes += Number(fill.run(now, row.model).changes)
        else {
          if (row.inputRate === null) db.prepare('DELETE FROM model_prices WHERE model=?').run(row.model)
          else
            db.prepare('INSERT OR REPLACE INTO model_prices(model,inputRate,outputRate) VALUES (?,?,?)').run(
              row.model,
              row.inputRate,
              row.outputRate
            )
          changes++
        }
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    res.json({ changes })
  })
}
