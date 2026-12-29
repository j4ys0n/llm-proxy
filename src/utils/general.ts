export function log(level: string, msg: string, error?: any) {
  console.log(`[${new Date().toISOString()}] [${level.toUpperCase()}] ${msg}`)
  if (error != null) {
    console.error(error)
  }
}
