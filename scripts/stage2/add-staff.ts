// Adds a person who may approve refunds, or gives them a new password. The password is shown once.
import { randomBytes } from 'node:crypto'
import { addStaff } from '../../src/approval/auth.ts'
import { loadConfig } from '../../src/config.ts'
import { openDb } from '../../src/db.ts'

const email = process.argv[2]
if (!email?.includes('@')) throw new Error('Usage: pnpm staff:add <email>')
const config = loadConfig()
const db = await openDb(config.DATABASE_URL)
const password = randomBytes(12).toString('base64url')
await addStaff(db, email, password)
await db.close()
console.log(`${email} can sign in at ${config.APPROVAL_URL}\nPassword: ${password}`)
