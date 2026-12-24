// Sits between the service and Medusa and loses chosen refund requests, to see what happens to the money.
import http from 'node:http'

// lost: the request never reaches Medusa. unanswered: Medusa handles it, but the answer never arrives.
export type Fault = 'lost' | 'unanswered'

export async function faultProxy(target: string, port: number) {
  const faults = new Map<string, Fault>()
  const refunds: { paymentId: string; key: string; fault: Fault | null }[] = []
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const paymentId = /^\/admin\/payments\/([^/]+)\/refund$/.exec(request.url ?? '')?.[1]
    let fault: Fault | null = null
    if (paymentId) {
      fault = faults.get(paymentId) ?? null
      faults.delete(paymentId)
      refunds.push({ paymentId, key: JSON.parse(body.toString()).idempotency_key, fault })
    }
    if (fault === 'lost') return void request.socket.destroy()
    const { host, connection, 'content-length': length, ...headers } = request.headers as Record<string, string>
    try {
      const answer = await fetch(target + request.url, { method: request.method, headers, ...(body.length && { body }) })
      const content = Buffer.from(await answer.arrayBuffer())
      // The connection stays open without an answer, so the service has to run into its own time limit.
      if (fault === 'unanswered') return
      response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' })
      response.end(content)
    } catch {
      request.socket.destroy()
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return {
    url: `http://127.0.0.1:${port}`,
    refunds,
    // Applies to the next refund of this payment only.
    fail: (paymentId: string, fault: Fault) => void faults.set(paymentId, fault),
    close: () => (server.closeAllConnections(), server.close()),
  }
}
