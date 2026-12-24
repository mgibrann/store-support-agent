import type { Server } from 'node:http'
import { createAdaptorServer } from '@hono/node-server'
import type { Hono } from 'hono'

// Listens on this computer only. Port 0 picks a free one.
export async function listen(app: Hono<any>, port: number): Promise<Server> {
  const server = createAdaptorServer({ fetch: app.fetch }) as Server
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return server
}

export function close(server: Server) {
  server.closeAllConnections()
  server.close()
}
