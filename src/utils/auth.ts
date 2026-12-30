import { Express, RequestHandler, Response } from 'express'
import { randomBytes, timingSafeEqual, scrypt } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { digest } from '../store'

const derive = promisify(scrypt)
const validPassword = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 12 && value !== 'secure_password'

export function registerAdmin(app: Express, env: NodeJS.ProcessEnv, db: DatabaseSync): RequestHandler {
  db.exec(
    'CREATE TABLE IF NOT EXISTS admin (id INTEGER PRIMARY KEY CHECK (id=1), username TEXT NOT NULL, salt TEXT NOT NULL, hash BLOB NOT NULL)'
  )
  const account = () => db.prepare('SELECT username,salt,hash FROM admin WHERE id=1').get()
  const configured = !!env.AUTH_USERNAME?.trim() && validPassword(env.AUTH_PASSWORD)
  const sessions = new Map<string, number>()
  const lifetime = 8 * 3600000
  const cookie = { httpOnly: true, secure: env.COOKIE_SECURE !== 'false', sameSite: 'strict' as const }
  let failures = 0,
    reset = 0
  let setupHash = ''
  const deadline = Date.now() + 30 * 60000
  if (!configured && !account()) {
    const code = randomBytes(16).toString('hex')
    setupHash = digest(code)
    console.log('One-time admin setup code (valid for 30 minutes): ' + code)
  }

  app.use(['/auth', '/api', '/nginx'], (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (req.get('X-Gateway-Admin') !== '1') return res.sendStatus(403)
    next()
  })
  function signIn(res: Response, username: string) {
    const now = Date.now()
    for (const [token, expiry] of sessions) if (expiry <= now) sessions.delete(token)
    if (sessions.size >= 100) return res.sendStatus(429)
    const token = randomBytes(32).toString('hex')
    sessions.set(token, now + lifetime)
    res.cookie('gateway_session', token, { ...cookie, maxAge: lifetime }).json({ username })
  }
  app.get('/auth/status', (req, res) =>
    res.json({ setup: !!setupHash, signed: (sessions.get(req.cookies.gateway_session) ?? 0) > Date.now() })
  )
  app.post('/auth/setup', async (req, res, next) => {
    if (!setupHash || account()) return res.sendStatus(409)
    const { code, username, password } = req.body ?? {}
    if (Date.now() >= deadline)
      return res.status(410).json({ error: 'Setup expired. Restart the container for a fresh code.' })
    if (typeof code !== 'string' || !timingSafeEqual(Buffer.from(digest(code)), Buffer.from(setupHash)))
      return res.status(403).json({ error: 'Check the setup code in the latest container logs.' })
    if (typeof username !== 'string' || !username.trim() || username.length > 100 || !validPassword(password))
      return res.status(400).json({ error: 'Choose a username and a new password of at least 12 characters.' })
    try {
      const salt = randomBytes(16).toString('hex')
      const hash = (await derive(password, salt, 64)) as Buffer
      const result = db.prepare('INSERT OR IGNORE INTO admin VALUES(1,?,?,?)').run(username.trim(), salt, hash)
      setupHash = ''
      if (!result.changes) return res.sendStatus(409)
      signIn(res, username.trim())
    } catch (e) {
      next(e)
    }
  })
  app.post('/auth/login', async (req, res, next) => {
    const now = Date.now()
    if (now >= reset) {
      failures = 0
      reset = now + 60000
    }
    if (failures >= 20) return res.sendStatus(429)
    failures++
    const { username, password } = req.body ?? {}
    if (setupHash || typeof username !== 'string' || typeof password !== 'string') return res.sendStatus(401)
    try {
      const row = account()
      const ok = row
        ? username === row.username &&
          timingSafeEqual((await derive(password, String(row.salt), 64)) as Buffer, row.hash as Uint8Array)
        : configured &&
          username === env.AUTH_USERNAME &&
          timingSafeEqual(Buffer.from(digest(password)), Buffer.from(digest(env.AUTH_PASSWORD!)))
      if (!ok) return res.sendStatus(401)
      failures = Math.max(0, failures - 1)
      signIn(res, username)
    } catch (e) {
      next(e)
    }
  })
  app.post('/auth/logout', (req, res) => {
    sessions.delete(req.cookies.gateway_session)
    res.clearCookie('gateway_session', cookie).sendStatus(204)
  })
  return (req, res, next) => {
    if ((sessions.get(req.cookies.gateway_session) ?? 0) <= Date.now()) return res.sendStatus(401)
    next()
  }
}
