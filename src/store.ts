import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tokensSQL } from './pricing'

export const digest = (key: string) => createHash('sha256').update(key).digest('hex')
export const generateKey = () => 'sk-' + randomBytes(32).toString('hex')
export interface Key {
  id: string
  username: string
  models: string[]
  rpm: number
  expires: number | null
}

export function openStore(dir = process.env.DATA_DIR || './data') {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'gateway.sqlite'))
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS keys (
      id TEXT PRIMARY KEY, username TEXT NOT NULL, hash TEXT UNIQUE NOT NULL,
      created INTEGER, revoked INTEGER, expires INTEGER, rpm INTEGER, models TEXT
    );
    CREATE TABLE IF NOT EXISTS usage (
      keyId TEXT REFERENCES keys(id), started INTEGER, duration INTEGER,
      model TEXT, endpoint TEXT, status INTEGER, input INTEGER, output INTEGER, cost REAL
    );
    CREATE INDEX IF NOT EXISTS by_key ON usage(keyId,started);
    CREATE INDEX IF NOT EXISTS by_time ON usage(started);
    CREATE TABLE IF NOT EXISTS model_prices (model TEXT PRIMARY KEY, rate REAL NOT NULL CHECK(rate >= 0));
    CREATE INDEX IF NOT EXISTS usage_by_model ON usage(model);
    CREATE TABLE IF NOT EXISTS routes (
      model TEXT PRIMARY KEY, provider TEXT, input REAL, output REAL
    );

  `)
  // Existing usage records have no request details.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('usage') WHERE name='details'").get())
    db.exec('ALTER TABLE usage ADD COLUMN details TEXT')
  // Preserve 1.10.0 flat prices as equal rates, then import older route prices
  // only for models without an explicit price. Never touch historical usage.
  if (db.prepare("SELECT 1 FROM pragma_table_info('model_prices') WHERE name='rate'").get()) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE model_prices RENAME TO flat_prices;
      CREATE TABLE model_prices(model TEXT PRIMARY KEY,inputRate REAL NOT NULL CHECK(inputRate>=0),outputRate REAL NOT NULL CHECK(outputRate>=0));
      INSERT INTO model_prices SELECT model,rate,rate FROM flat_prices;
      INSERT OR IGNORE INTO model_prices SELECT model,input,output FROM routes WHERE input IS NOT NULL AND output IS NOT NULL;
      DROP TABLE flat_prices;
      COMMIT;`)
  }
  return db
}

export function addKey(db: DatabaseSync, key: string, options: Partial<Key>) {
  if (!/^[a-zA-Z0-9._~+/-]{32,8192}={0,2}$/.test(key)) throw new Error('Invalid key')
  return addKeyHash(db, digest(key), options)
}

export function addKeyHash(db: DatabaseSync, hash: string, options: Partial<Key>) {
  const { username, models = [], rpm = 0, expires = null } = options
  if (
    typeof username !== 'string' ||
    !username.trim() ||
    username.length > 100 ||
    !Array.isArray(models) ||
    models.length > 200 ||
    models.some((m) => typeof m !== 'string' || !m.trim() || m.length > 256) ||
    !Number.isSafeInteger(rpm) ||
    rpm < 0 ||
    (expires !== null && (!Number.isSafeInteger(expires) || expires <= Date.now())) ||
    typeof hash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(hash)
  )
    throw new Error('Invalid key or settings')
  const id = randomUUID()
  db.prepare('INSERT INTO keys VALUES (?,?,?,?,NULL,?,?,?)').run(
    id,
    username.trim(),
    hash,
    Date.now(),
    expires,
    rpm,
    JSON.stringify(models)
  )
  return id
}

export function lookup(db: DatabaseSync, secret: string): Key | undefined {
  const row = db
    .prepare(
      `SELECT id,username,models,rpm,expires FROM keys
    WHERE hash=? AND revoked IS NULL AND (expires IS NULL OR expires>?)`
    )
    .get(digest(secret), Date.now())
  if (row) return { ...row, models: JSON.parse(String(row.models)) } as Key
}

export function report(db: DatabaseSync, days: number, keyId: string) {
  const args = [Date.now() - days * 86400000, keyId, keyId]
  const where = " FROM usage JOIN keys ON keys.id=usage.keyId WHERE started>=? AND (?='' OR keyId=?)"
  const summary = db
    .prepare(
      `SELECT keyId, username, model, count(*) requests,
    sum(status>=400) errors, round(avg(duration)) latency,
    sum(input) input, sum(output) output, count(${tokensSQL}) metered, sum(${tokensSQL}) tokens,
    sum(cost) cost, count(cost) priced` +
        where +
        ' GROUP BY keyId,model ORDER BY requests DESC'
    )
    .all(...args)
  const recent = db.prepare('SELECT username,usage.*' + where + ' ORDER BY started DESC LIMIT 100').all(...args)
  return {
    summary,
    recent: recent.map(({ details, ...row }) => ({ ...row, details: details ? JSON.parse(String(details)) : null }))
  }
}
