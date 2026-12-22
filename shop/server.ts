// A demo shop page. Choosing a customer stands in for signing in: it has no password,
// so it only listens on this machine and only offers made-up customers.
import { createHmac } from 'node:crypto'
import http from 'node:http'
import { z } from 'zod'

const env = z
  .object({
    MEDUSA_URL: z.url(),
    MEDUSA_SECRET_KEY: z.string().min(1),
    CHATWOOT_URL: z.url(),
    CHATWOOT_WIDGET_TOKEN: z.string().min(1),
    CHATWOOT_IDENTITY_KEY: z.string().min(1),
    SHOP_PORT: z.coerce.number().int().default(8000),
  })
  .parse(process.env)

interface Customer {
  id: string
  email: string
  first_name: string
  last_name: string
}

async function demoCustomers(): Promise<Customer[]> {
  const response = await fetch(`${env.MEDUSA_URL}/admin/customers?q=demo.example`, {
    headers: { authorization: `Basic ${env.MEDUSA_SECRET_KEY}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`Medusa answered HTTP ${response.status}`)
  const { customers } = (await response.json()) as { customers: Customer[] }
  return customers.filter((customer) => customer.email.endsWith('@demo.example'))
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const script = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c')

function page(customers: Customer[], signedIn: Customer | undefined): string {
  const identity = signedIn && {
    id: signedIn.id,
    name: `${signedIn.first_name} ${signedIn.last_name}`,
    hash: createHmac('sha256', env.CHATWOOT_IDENTITY_KEY).update(signedIn.id).digest('hex'),
  }
  const links = customers
    .map((c) => `<li><a href="/?customer=${encodeURIComponent(c.id)}">Sign in as ${escapeHtml(c.first_name)} ${escapeHtml(c.last_name)}</a></li>`)
    .join('')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Demo shop</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.6}</style>
</head>
<body>
<h1>Demo shop</h1>
<p>${signedIn ? `Signed in as ${escapeHtml(signedIn.first_name)}. <a href="/">Sign out</a>` : 'You are not signed in.'}</p>
<ul>${links}</ul>
<p>Use the chat button to ask about an order, shipping, or payment. This is a demo with made-up data.</p>
<script>
const identity = ${script(identity ?? null)};
window.addEventListener('chatwoot:ready', () => {
  if (identity) {
    window.$chatwoot.setUser(identity.id, { name: identity.name, identifier_hash: identity.hash });
    localStorage.setItem('demo-signed-in', '1');
  } else if (localStorage.getItem('demo-signed-in')) {
    window.$chatwoot.reset();
    localStorage.removeItem('demo-signed-in');
  }
});
const sdk = document.createElement('script');
sdk.src = ${script(env.CHATWOOT_URL)} + '/packs/js/sdk.js';
sdk.onload = () => window.chatwootSDK.run({ websiteToken: ${script(env.CHATWOOT_WIDGET_TOKEN)}, baseUrl: ${script(env.CHATWOOT_URL)} });
document.body.appendChild(sdk);
</script>
</body>
</html>`
}

http
  .createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (request.method !== 'GET' || url.pathname !== '/') {
      response.statusCode = 404
      return response.end()
    }
    try {
      const customers = await demoCustomers()
      const signedIn = customers.find((customer) => customer.id === url.searchParams.get('customer'))
      response.setHeader('content-type', 'text/html; charset=utf-8')
      response.setHeader('cache-control', 'no-store')
      response.end(page(customers, signedIn))
    } catch (error) {
      console.error((error as Error).message)
      response.statusCode = 502
      response.end('The store is not reachable. Is Medusa running?')
    }
  })
  .listen(env.SHOP_PORT, '127.0.0.1', () => console.log(`Demo shop on http://localhost:${env.SHOP_PORT}`))
