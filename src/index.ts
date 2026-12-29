import 'dotenv/config'
import { createApp } from './app'

const { app, refresh, nginx } = createApp(process.env)
if (process.env.START_NGINX !== 'false') void nginx.start()
void refresh()
setInterval(refresh, 60000).unref()
const server = app.listen(Number(process.env.PORT || 8080), process.env.BIND_HOST || '127.0.0.1')
server.once('listening', () => {
  const addr = server.address()
  if (addr && typeof addr === 'object') console.log('Gateway listening on port ' + addr.port)
})
