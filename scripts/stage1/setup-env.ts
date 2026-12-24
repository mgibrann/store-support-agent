// Writes the root .env from the local Chatwoot and Medusa setup. Existing values are kept.
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'

const root = new URL('../../', import.meta.url)

async function readEnv(path: string): Promise<Record<string, string>> {
  const text = await readFile(new URL(path, root), 'utf8').catch(() => '')
  return Object.fromEntries(
    text.split('\n').filter((line) => line && !line.startsWith('#') && line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  )
}

const current = await readEnv('.env')
const chatwoot = await readEnv('infra/chatwoot/.env.stage0')
const medusa = await readEnv('infra/medusa/.env.admin')
if (!chatwoot.CHATWOOT_BOT_SECRET || !medusa.MEDUSA_ADMIN_PASSWORD) throw new Error('Set up Chatwoot and Medusa first, see infra/README.md.')

const medusaUrl = current.MEDUSA_URL ?? 'http://localhost:9000'

async function createSecretKey(): Promise<string> {
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(medusaUrl + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`Medusa POST ${path}: HTTP ${response.status}`)
    return response.json() as Promise<any>
  }
  const { token } = await post('/auth/user/emailpass', { email: medusa.MEDUSA_ADMIN_EMAIL, password: medusa.MEDUSA_ADMIN_PASSWORD })
  const { api_key } = await post('/admin/api-keys', { title: 'support agent', type: 'secret' }, { authorization: `Bearer ${token}` })
  return api_key.token
}

const values: Record<string, string> = {
  DATABASE_URL: 'postgres://postgres:medusa-local-only@localhost:5434/support_agent',
  MEDUSA_URL: medusaUrl,
  MEDUSA_SECRET_KEY: current.MEDUSA_SECRET_KEY || (await createSecretKey()),
  CHATWOOT_URL: 'http://localhost:3000',
  ...chatwoot,
  LLM_BASE_URL: 'https://ai.sumopod.com/v1',
  MODEL_ID: 'claude-haiku-5-5',
  MODEL_EFFORT: '',
  SUMOPOD_API_KEY: '',
  APPROVAL_URL: 'http://localhost:4600',
  SESSION_SECRET: randomBytes(32).toString('hex'),
  ...Object.fromEntries(Object.entries(current).filter(([, value]) => value)),
}

await writeFile(new URL('.env', root), Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 })
console.log(values.SUMOPOD_API_KEY ? '.env is ready.' : '.env is ready. Add your key after SUMOPOD_API_KEY=')
