export interface Helpdesk {
  status(conversationId: number): Promise<string>
  reply(conversationId: number, content: string): Promise<void>
  note(conversationId: number, content: string): Promise<void>
  handOver(conversationId: number): Promise<void>
}

export function chatwootClient(baseUrl: string, accountId: number, botToken: string): Helpdesk {
  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const response = await fetch(`${baseUrl}/api/v1/accounts/${accountId}/conversations/${path}`, {
      method,
      headers: { 'content-type': 'application/json', api_access_token: botToken },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`Chatwoot ${method} ${path}: HTTP ${response.status}`)
    return response.json()
  }
  return {
    status: async (id) => (await call('GET', `${id}`)).status,
    reply: async (id, content) => void (await call('POST', `${id}/messages`, { content, message_type: 'outgoing' })),
    note: async (id, content) => void (await call('POST', `${id}/messages`, { content, private: true })),
    handOver: async (id) => void (await call('POST', `${id}/toggle_status`, { status: 'open' })),
  }
}
