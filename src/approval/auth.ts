import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { Queryable } from '../db.ts'

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, length: number) => Promise<Buffer>
const SESSION_MS = 8 * 60 * 60 * 1000
const MAX_FAILURES = 5
const FAILURE_WINDOW_MS = 60_000

export interface Staff {
  id: string
  email: string
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 32)).toString('hex')}`
}

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':').map((part) => Buffer.from(part, 'hex'))
  return timingSafeEqual(await scrypt(password, salt!, 32), hash!)
}

// Compared against when there is no such person, so that the answer takes as long.
const nobody = hashPassword(randomBytes(16).toString('hex'))

export function staffAuth(db: Queryable, secret: string, now: () => Date) {
  const sign = (purpose: string, value: string) => createHmac('sha256', secret).update(`${purpose}:${value}`).digest('base64url')
  const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
  const failures = new Map<string, number[]>()

  return {
    async signIn(email: string, password: string): Promise<{ session: string } | 'wrong' | 'too_many'> {
      const key = email.trim().toLowerCase()
      const since = now().getTime() - FAILURE_WINDOW_MS
      const recent = (failures.get(key) ?? []).filter((at) => at > since)
      if (recent.length >= MAX_FAILURES) return 'too_many'
      const { rows } = await db.query('select id, password_hash from staff where email = $1', [key])
      if (!(await passwordMatches(password, rows[0]?.password_hash ?? (await nobody))) || !rows[0]) {
        for (const [other, times] of failures) if (times.at(-1)! <= since) failures.delete(other)
        failures.set(key, [...recent, now().getTime()])
        return 'wrong'
      }
      failures.delete(key)
      const value = `${rows[0].id}.${now().getTime() + SESSION_MS}`
      return { session: `${value}.${sign('session', value)}` }
    },

    async staffOf(session: string | undefined): Promise<Staff | null> {
      const [id, expires, signature] = session?.split('.') ?? []
      if (!id || !expires || !signature || !equal(signature, sign('session', `${id}.${expires}`))) return null
      if (Number(expires) < now().getTime()) return null
      return (await db.query('select id, email from staff where id = $1', [id])).rows[0] ?? null
    },

    csrfToken: (session: string) => sign('csrf', session),
    csrfMatches: (session: string, token: string) => equal(token, sign('csrf', session)),
  }
}

export async function addStaff(db: Queryable, email: string, password: string): Promise<void> {
  await db.query('insert into staff (email, password_hash) values ($1, $2) on conflict (email) do update set password_hash = excluded.password_hash', [
    email.trim().toLowerCase(),
    await hashPassword(password),
  ])
}
