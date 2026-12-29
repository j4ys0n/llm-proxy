import 'dotenv/config'
import { readFileSync } from 'node:fs'
import { addKey, openStore } from './store'

try {
  if (process.argv.length !== 3 || process.stdin.isTTY) throw new Error()
  const key = readFileSync(0, 'utf8').trim()
  const db = openStore()
  try {
    const id = addKey(db, key, { username: process.argv[2] })
    console.log('Imported inference key with ID', id)
  } finally {
    db.close()
  }
} catch {
  console.error(
    'Import failed. Supply one unique key on stdin and a name as the only argument. Check data directory permissions.'
  )
  process.exitCode = 1
}
