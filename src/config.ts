import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import { EFFORTS } from './agent/gateway.ts'

const schema = z.object({
  DATABASE_URL: z.url(),
  MEDUSA_URL: z.url(),
  MEDUSA_SECRET_KEY: z.string().min(1),
  CHATWOOT_URL: z.url(),
  CHATWOOT_ACCOUNT_ID: z.coerce.number().int().positive(),
  CHATWOOT_BOT_TOKEN: z.string().min(1),
  CHATWOOT_BOT_SECRET: z.string().min(1),
  LLM_BASE_URL: z.url().default('https://ai.sumopod.com/v1'),
  MODEL_ID: z.string().min(1).default('claude-haiku-5-5'),
  // Left out of the request when empty, so the model uses its own default.
  MODEL_EFFORT: z.preprocess((value) => value || undefined, z.enum(EFFORTS).optional()),
  PORT: z.coerce.number().int().default(4567),
  // Where staff open the approval page, and the port it listens on.
  APPROVAL_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:4600'),
  APPROVAL_PORT: z.coerce.number().int().default(4600),
  SESSION_SECRET: z.string().min(32),
})

export type Config = z.infer<typeof schema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env)
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))]
    throw new Error(`Missing or invalid settings: ${names.join(', ')}. Run "pnpm setup-env" and check .env.`)
  }
  return result.data
}

export function codeVersion(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return 'unknown'
  }
}
