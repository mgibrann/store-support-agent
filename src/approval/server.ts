import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie'
import { csrf } from 'hono/csrf'
import { HTTPException } from 'hono/http-exception'
import { secureHeaders } from 'hono/secure-headers'
import { approve, getProposal, proposalsForOrder, reject, type Proposal } from '../actions/proposals.ts'
import type { Db } from '../db.ts'
import type { Store } from '../medusa/client.ts'
import { decideRefund } from '../policy/refund.ts'
import { staffAuth, type Staff } from './auth.ts'
import { listPage, loginPage, messagePage, proposalPage, type ProposalView, type SignedIn } from './pages.ts'

const MAX_FORM_BYTES = 10_000
const COOKIE = 'staff_session'
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export interface ApprovalSettings {
  db: Db
  store: Store
  sessionSecret: string
  // The address staff use. Forms must come from it, and cookies are limited to HTTPS when it is HTTPS.
  url: string
  conversationUrl: (conversationId: number) => string
  now: () => Date
}

// Set for every page behind the sign-in.
interface Env {
  Variables: { staff: Staff; user: SignedIn; proposal: Proposal }
}

export function approvalApp({ db, store, sessionSecret, url, conversationUrl, now }: ApprovalSettings): Hono<Env> {
  const auth = staffAuth(db, sessionSecret, now)
  const cookie = { path: '/', httpOnly: true, sameSite: 'Lax', secure: url.startsWith('https:') } as const

  async function view(proposal: Proposal): Promise<ProposalView> {
    const rows = async (sql: string, value: unknown) => (await db.query(sql, [value])).rows
    const [staff, events, modelCalls, toolCalls, customerMessages, facts] = await Promise.all([
      rows('select email from staff where id = $1', proposal.decided_by),
      rows('select from_state, to_state, actor, detail, at from proposal_events where proposal_id = $1 order by id', proposal.id),
      rows('select * from model_calls where run_id = $1 order by id', proposal.run_id),
      rows('select * from tool_calls where run_id = $1 order by id', proposal.run_id),
      db
        .query('select content, received_at from webhook_events where conversation_id = $1 and customer_id = $2 order by message_id desc limit 20', [proposal.conversation_id, proposal.customer_id])
        .then((result) => result.rows.reverse()),
      proposal.state === 'proposed' ? readStore(proposal) : null,
    ])
    return { proposal, decidedBy: staff[0]?.email ?? null, store: facts, customerMessages, events, modelCalls, toolCalls, conversationUrl: conversationUrl(proposal.conversation_id) }
  }

  async function readStore(proposal: Proposal): Promise<ProposalView['store']> {
    try {
      const order = await store.getRefundOrder(proposal.customer_id, { id: proposal.order_id })
      if (!order) return 'unavailable'
      const all = await proposalsForOrder(db, proposal.order_id)
      return decideRefund(
        order,
        { lineId: proposal.order_line_id, quantity: proposal.quantity, reason: proposal.reason, requestedAt: proposal.requested_at },
        all.filter((other) => other.id !== proposal.id),
        all.map((other) => other.id),
      )
    } catch (error) {
      console.error('could not check a proposal against the store:', (error as Error).message)
      return 'unavailable'
    }
  }

  // Only a path on this site, so that a link cannot send staff elsewhere after signing in.
  const localPath = (wanted: unknown) => (typeof wanted === 'string' && /^\/(proposals\/[0-9a-f-]{36})?$/.test(wanted) ? wanted : '/')
  const field = (form: Record<string, unknown>, name: string) => (typeof form[name] === 'string' ? form[name] : '')

  const app = new Hono<Env>()
  app.use(
    secureHeaders({
      contentSecurityPolicy: { defaultSrc: ["'none'"], styleSrc: ["'unsafe-inline'"], formAction: ["'self'"], frameAncestors: ["'none'"], baseUri: ["'none'"] },
      xFrameOptions: 'DENY',
      // With the default, no-referrer, browsers hide the origin of a form, which csrf() needs.
      referrerPolicy: 'same-origin',
      // For whoever puts HTTPS in front of this to decide, as it also applies to other sites on the domain.
      strictTransportSecurity: false,
    }),
    async (c, next) => {
      c.header('cache-control', 'no-store')
      await next()
    },
    // Forms of other sites are refused, also the login form. The address is given because behind
    // a proxy that adds HTTPS, this server only sees http.
    csrf({ origin: new URL(url).origin }),
    bodyLimit({ maxSize: MAX_FORM_BYTES }),
  )

  app.get('/login', (c) => c.html(loginPage(localPath(c.req.query('next')))))
  app.post('/login', async (c) => {
    const form = await c.req.parseBody()
    const next = localPath(form.next)
    const result = await auth.signIn(field(form, 'email'), field(form, 'password'))
    if (result === 'too_many') return c.html(loginPage(next, 'Too many attempts. Wait a minute and try again.'), 429)
    if (result === 'wrong') return c.html(loginPage(next, 'The email or password is not correct.'), 401)
    await setSignedCookie(c, COOKIE, result.session, sessionSecret, cookie)
    return c.redirect(next, 303)
  })

  // Everything below needs a signed-in person, and every form the token of their session.
  app.use(async (c, next) => {
    const post = c.req.method === 'POST'
    const session = await getSignedCookie(c, sessionSecret, COOKIE)
    const staff = session ? await auth.staffOf(session) : null
    if (!session || !staff) return post ? c.html(loginPage('/', 'Sign in again. Nothing was changed.'), 401) : c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`, 303)
    const user = { email: staff.email, csrf: auth.csrfToken(session) }
    if (post && !auth.csrfMatches(session, field(await c.req.parseBody(), 'csrf'))) {
      return c.html(messagePage('Refused', 'The form is no longer valid. Go back, reload the page, and try again.', user), 403)
    }
    c.set('staff', staff)
    c.set('user', user)
    await next()
  })

  app.post('/logout', (c) => {
    deleteCookie(c, COOKIE, cookie)
    return c.redirect('/login', 303)
  })

  app.get('/', async (c) => {
    const [waiting, recent] = await Promise.all([
      db.query("select * from proposals where state = 'proposed' order by requested_at"),
      db.query("select * from proposals where state <> 'proposed' order by coalesce(decided_at, requested_at) desc limit 20"),
    ])
    return c.html(listPage(waiting.rows, recent.rows, c.var.user))
  })

  app.use('/proposals/:id/*', async (c, next) => {
    const id = c.req.param('id')
    const proposal = UUID.test(id) ? await getProposal(db, id) : null
    if (!proposal) return c.html(messagePage('Not found', 'There is no such refund request.', c.var.user), 404)
    c.set('proposal', proposal)
    await next()
  })

  app.get('/proposals/:id', async (c) => c.html(proposalPage(await view(c.var.proposal), c.var.user)))

  app.post('/proposals/:id/:action{approve|reject}', async (c) => {
    const { proposal, staff, user } = c.var
    const reason = field(await c.req.parseBody(), 'reason').trim().slice(0, 500)
    const rejecting = c.req.param('action') === 'reject'
    if (rejecting && !reason) return c.html(proposalPage(await view(proposal), user, 'Give a reason for rejecting.'), 400)
    const result = rejecting ? await reject(db, proposal.id, staff, reason, now()) : await approve(db, proposal.id, staff, now())
    if (result === 'done') return c.redirect(`/proposals/${proposal.id}`, 303)
    return c.html(proposalPage(await view((await getProposal(db, proposal.id))!), user, 'This request is no longer waiting for a decision. Nothing was changed.'), 409)
  })

  app.notFound((c) => c.html(messagePage('Not found', 'There is no such page.', c.get('user')), 404))

  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      const why = error.status === 413 ? 'The form is too large.' : 'The form was sent from another site.'
      return c.html(messagePage('Refused', why), error.status)
    }
    console.error('approval page:', error.message)
    return c.html(messagePage('Something went wrong', 'Nothing may have been changed. Reload the request to see its state.'), 500)
  })

  return app
}
