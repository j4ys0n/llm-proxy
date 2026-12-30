import express, { Express, RequestHandler } from 'express'
import { DatabaseSync } from 'node:sqlite'

// Only reviewed routes belong here. Never forward arbitrary admin-supplied URLs.
export const catalog = [
  ['/v1/models', 'Model discovery', true],
  ['/v1/chat/completions', 'Chat', true],
  ['/v1/completions', 'Text completion', true],
  ['/v1/audio/speech', 'Text to speech', true],
  ['/v1/audio/transcriptions', 'Speech to text', true],
  ['/v1/audio/translations', 'Audio translation', true],
  ['/v1/embeddings', 'Embeddings', false],
  ['/pooling', 'Pooling', false],
  ['/tokenize', 'Tokenization', false],
  ['/detokenize', 'Detokenization', false],
  ['/v1/messages', 'Messages', false],
  ['/v1/messages/count_tokens', 'Message token counts', false],
  ['/v1/responses', 'Stateless responses', false],
  ['/v1/chat/completions/batch', 'Batch chat', false],
  ['/generative_scoring', 'Generative scoring', false],
  ['/v1/systemone', 'Structured decisions', false],
  ['/v1/decisions', 'Decisions', false]
].map(([path, label, enabled]) => ({
  path: String(path),
  label: String(label),
  enabled: Boolean(enabled),
  method: path === '/v1/models' ? 'GET' : 'POST'
}))

export function endpointPolicy(app: Express, db: DatabaseSync, admin: RequestHandler) {
  // Scope zero is the gateway. An upstream can narrow, never widen, its permissions.
  db.exec('CREATE TABLE IF NOT EXISTS endpoints(path TEXT,scope INTEGER,enabled INTEGER,PRIMARY KEY(path,scope))')
  const read = db.prepare('SELECT enabled FROM endpoints WHERE path=? AND scope=?')
  function allows(path: string, scope = 0) {
    const endpoint = catalog.find((e) => e.path === path)
    if (!endpoint) return false
    const row = read.get(path, scope)
    return row ? !!row.enabled : scope !== 0 || endpoint.enabled
  }
  app.get('/api/endpoints', admin, (_, res) => {
    const servers = db.prepare('SELECT id FROM providers').all()
    res.json(
      catalog.map((e) => ({
        ...e,
        enabled: allows(e.path),
        excluded: servers.map((s) => Number(s.id)).filter((id) => !allows(e.path, id))
      }))
    )
  })
  app.post('/api/endpoints', admin, (req, res) => {
    const { path, scope = 0, enabled } = req.body ?? {}
    if (
      !catalog.some((e) => e.path === path) ||
      typeof enabled !== 'boolean' ||
      !Number.isSafeInteger(scope) ||
      (scope !== 0 && !db.prepare('SELECT 1 FROM providers WHERE id=?').get(scope))
    )
      return res.sendStatus(400)
    db.prepare('INSERT OR REPLACE INTO endpoints VALUES (?,?,?)').run(path, scope, Number(enabled))
    res.sendStatus(204)
  })
  const guard: RequestHandler = (req, res, next) => {
    if (!catalog.some((e) => e.path === req.path && e.method === req.method) || !allows(req.path)) {
      res.locals.failure = 'endpoint_disabled'
      return res.sendStatus(404)
    }
    next()
  }
  return { allows, guard }
}

export const audioPaths = ['/v1/audio/transcriptions', '/v1/audio/translations']
export function parseInference(limit: string): RequestHandler {
  const json = express.json({ limit })
  const upload = express.raw({ type: 'multipart/form-data', limit: '50mb', inflate: false })
  return (req, res, next) => {
    if (!audioPaths.includes(req.path)) return json(req, res, next)
    if (!req.is('multipart/form-data')) return res.sendStatus(415)
    upload(req, res, async (err) => {
      if (err) return next(err)
      try {
        const form = await new Response(req.body, { headers: { 'content-type': req.get('content-type')! } }).formData()
        if (
          form.getAll('model').length !== 1 ||
          form.getAll('file').length !== 1 ||
          !(form.get('file') instanceof File)
        )
          return res.sendStatus(400)
        res.locals.audio = form
        req.body = { model: form.get('model') }
      } catch {
        return res.sendStatus(400)
      }
      next()
    })
  }
}
