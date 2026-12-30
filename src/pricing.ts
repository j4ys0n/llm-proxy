import { DatabaseSync } from 'node:sqlite'
import { Express, RequestHandler } from 'express'

// The provider's total already includes cached and reasoning tokens.
// Some embedding servers return only an input count.
export const tokensSQL = `coalesce(json_extract(details, '$.totalTokens'), input + output,
  CASE WHEN endpoint='/v1/embeddings' THEN input END)`
const eligible = 'status BETWEEN 200 AND 299 AND cost IS NULL'

export function rateFor(db: DatabaseSync, model: string) {
  const row = db.prepare('SELECT rate FROM model_prices WHERE model=?').get(model)
  return row ? Number(row.rate) : null
}

function validRate(rate: unknown) {
  return rate === null || (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 1e9)
}

export function pricing(app: Express, db: DatabaseSync, admin: RequestHandler) {
  const pending = db.prepare(`SELECT count(*) requests, coalesce(sum(${tokensSQL}),0) tokens
    FROM usage WHERE model=? AND ${eligible} AND ${tokensSQL} IS NOT NULL`)
  const fill = db.prepare(`UPDATE usage SET cost=(${tokensSQL}) * ? / 1000000.0,
    details=json_set(coalesce(details,'{}'),'$.ratePerMillion',?,'$.backfilledAt',?,'$.totalTokens',${tokensSQL})
    WHERE model=? AND ${eligible} AND ${tokensSQL} IS NOT NULL`)

  app.get('/api/pricing', admin, (_, res) => {
    const prices = db.prepare('SELECT model,rate FROM model_prices').all()
    const history = db
      .prepare(
        `SELECT model,count(*) requests,
      count(CASE WHEN ${eligible} THEN ${tokensSQL} END) pending,
      coalesce(sum(CASE WHEN ${eligible} THEN ${tokensSQL} END),0) tokens,
      count(CASE WHEN ${eligible} AND ${tokensSQL} IS NULL THEN 1 END) unmetered
      FROM usage GROUP BY model`
      )
      .all()
    res.json({ prices, history })
  })

  // Saving a rate and assigning costs to historical requests are separate actions.
  // Check the preview again under a write lock so a stale tab cannot overwrite prices.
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
          !validRate(r.rate) ||
          (action === 'save' ? !validRate(r.previous) : r.rate === null)
      ) ||
      new Set(rows.map((r) => r.model)).size !== rows.length
    )
      return res.status(400).json({ error: 'Check the model IDs and rates.' })
    let changes = 0
    const now = Date.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        const current = rateFor(db, row.model)
        const preview = action === 'backfill' ? pending.get(row.model) : null
        if (
          current !== (action === 'save' ? row.previous : row.rate) ||
          (preview && (preview.requests !== row.pending || preview.tokens !== row.tokens))
        ) {
          db.exec('ROLLBACK')
          return res.status(409).json({ error: 'Rates or usage changed. Refresh Pricing and review again.' })
        }
        if (action === 'backfill') {
          changes += Number(fill.run(current, current, now, row.model).changes)
        } else {
          if (row.rate === null) db.prepare('DELETE FROM model_prices WHERE model=?').run(row.model)
          else db.prepare('INSERT OR REPLACE INTO model_prices(model,rate) VALUES (?,?)').run(row.model, row.rate)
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
