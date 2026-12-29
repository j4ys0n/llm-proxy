import { Express, RequestHandler } from 'express'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { digest } from '../store'

export function registerAdmin(app: Express, env: NodeJS.ProcessEnv): RequestHandler {
  const { AUTH_USERNAME: username, AUTH_PASSWORD: password } = env
  if (!username?.trim() || !password || password.length < 12 || password === 'secure_password')
    throw new Error('Set AUTH_USERNAME and a new AUTH_PASSWORD of at least 12 characters')
  const sessions = new Map<string, number>()
  const lifetime = 8 * 3600000
  const cookie = { httpOnly: true, secure: env.COOKIE_SECURE !== 'false', sameSite: 'strict' as const }
  let failures = 0,
    reset = 0
  app.use(['/auth', '/api', '/nginx'], (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (req.get('X-Gateway-Admin') !== '1') return res.sendStatus(403)
    next()
  })
  app.post('/auth/login', (req, res) => {
    const now = Date.now()
    if (now >= reset) {
      failures = 0
      reset = now + 60000
    }
    if (failures >= 20) return res.sendStatus(429)
    if (
      req.body?.username !== username ||
      typeof req.body.password !== 'string' ||
      !timingSafeEqual(Buffer.from(digest(password)), Buffer.from(digest(req.body.password)))
    ) {
      failures++
      return res.sendStatus(401)
    }
    for (const [token, expiry] of sessions) if (expiry <= now) sessions.delete(token)
    if (sessions.size >= 100) return res.sendStatus(429)
    const token = randomBytes(32).toString('hex')
    sessions.set(token, now + lifetime)
    res.cookie('gateway_session', token, { ...cookie, maxAge: lifetime }).json({ username })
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
