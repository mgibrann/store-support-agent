import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { Queryable } from '../db.ts'

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, length: number) => Promise<Buffer>
const SESSION_MS = 8 * 60 * 60 * 1000
const MAX_FAILURES = 5
const FAILURE_WINDOW_MS = 60_000

export interface Staff {
  id: number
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
  const csrfToken = (session: string) => createHmac('sha256', secret).update(`csrf:${session}`).digest('base64url')
  const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
  const failures = new Map<string, number[]>()

  return {
    async signIn(email: string, password: string): Promise<{ session: string } | 'wrong' | 'too_many'> {
      const key = email.trim().toLowerCase()
      const since = now().getTime() - FAILURE_WINDOW_MS
      const recent = (failures.get(key) ?? []).filter((at) => at > since)
      if (recent.length >= MAX_FAILURES) return 'too_many'
      const staff = await db.orm.public.Staff.first({ email: key })
      if (!(await passwordMatches(password, staff?.password_hash ?? (await nobody))) || !staff) {
        for (const [other, times] of failures) if (times.at(-1)! <= since) failures.delete(other)
        failures.set(key, [...recent, now().getTime()])
        return 'wrong'
      }
      failures.delete(key)
      return { session: `${staff.id}.${now().getTime() + SESSION_MS}` }
    },

    // The session comes from a signed cookie, whose signature has been checked by then.
    async staffOf(session: string): Promise<Staff | null> {
      const [id, expires] = session.split('.')
      if (!(Number(expires) >= now().getTime())) return null
      return db.orm.public.Staff.select('id', 'email').first({ id: Number(id) })
    },

    csrfToken,
    csrfMatches: (session: string, token: string) => equal(token, csrfToken(session)),
  }
}

export async function addStaff(db: Queryable, email: string, password: string): Promise<void> {
  const password_hash = await hashPassword(password)
  await db.orm.public.Staff.upsert({
    create: { email: email.trim().toLowerCase(), password_hash },
    update: { password_hash },
    conflictOn: ['email'],
  })
}
