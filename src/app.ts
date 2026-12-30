import express from 'express'
import { pricing } from './pricing'
import { registerAccess } from './access'
import path from 'node:path'
import cookieParser from 'cookie-parser'
import { addKey, addKeyHash, generateKey, openStore, report } from './store'
import { registerAdmin } from './utils/auth'
import { gateway } from './controllers/llm'
import { vault } from './providers'
import { NginxController } from './controllers/nginx'

export function createApp(env: NodeJS.ProcessEnv) {
  const app = express()
  app.disable('x-powered-by')
  const dir = env.DATA_DIR || './data'
  const db = openStore(dir)
  registerAccess(app, db, env)
  app.use((_, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'"
    })
    next()
  })
  app.use(['/api', '/auth', '/nginx'], express.json({ limit: env.PAYLOAD_LIMIT || '1mb' }))
  app.use(cookieParser())
  app.use('/static/assets', express.static(path.join(__dirname, 'static/assets')))
  app.get('/favicon.ico', (_, res) => res.sendStatus(204))
  app.get('/', (_, res) => res.send('LLM Proxy'))
  app.get(['/admin', '/keys'], (_, res) => res.sendFile(path.join(__dirname, 'static', 'index.html')))
  const admin = registerAdmin(app, env, db)
  pricing(app, db, admin)
  app.post('/api/keys/import', admin, (req, res) => {
    try {
      const id = addKeyHash(db, req.body.hash, req.body)
      res.status(201).json({ id })
    } catch {
      res.status(400).json({ error: 'Check the key and settings. Existing or revoked keys cannot be imported again.' })
    }
  })
  app.get('/api/keys', admin, (_, res) => {
    const keys = db
      .prepare('SELECT id,username,created,revoked,expires,rpm,models FROM keys ORDER BY created DESC')
      .all()
    res.json(keys.map((k) => ({ ...k, models: JSON.parse(String(k.models)) })))
  })
  app.post('/api/keys', admin, (req, res) => {
    try {
      const key = generateKey()
      const id = addKey(db, key, req.body)
      res.status(201).json({ id, key })
    } catch {
      res.status(400).json({ error: 'Check name, limits and expiry.' })
    }
  })
  app.delete('/api/keys/:id', admin, (req, res) => {
    const result = db.prepare('UPDATE keys SET revoked=? WHERE id=? AND revoked IS NULL').run(Date.now(), req.params.id)
    res.sendStatus(result.changes ? 204 : 404)
  })
  app.get('/api/analytics', admin, (req, res) => {
    const days = Number(req.query.days ?? 7)
    const id = String(req.query.id ?? '')
    if (!Number.isInteger(days) || days < 1 || days > 365) return res.sendStatus(400)
    res.json(report(db, days, id))
  })
  const nginx = new NginxController({ app, requestHandlers: [admin] })
  if (env.ENABLE_NGINX_ADMIN === 'true') nginx.registerRoutes()
  const refresh = gateway(app, db, env.TARGET_URLS ?? '', admin, vault(dir), env.PAYLOAD_LIMIT || '1mb')
  const errors: express.ErrorRequestHandler = (err, req, res, next) => {
    if (res.headersSent) return next(err)
    res.sendStatus(err.status === 413 ? 413 : err.status === 415 ? 415 : err.status === 400 ? 400 : 500)
  }
  app.use(errors)
  return { app, db, refresh, nginx }
}
