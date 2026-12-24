import http from 'node:http'
import { approve, getProposal, proposalsForOrder, reject, type Proposal } from '../actions/proposals.ts'
import type { Db } from '../db.ts'
import type { Store } from '../medusa/client.ts'
import { decideRefund } from '../policy/refund.ts'
import { staffAuth } from './auth.ts'
import { listPage, loginPage, messagePage, proposalPage, type ProposalView } from './pages.ts'

const MAX_FORM_BYTES = 10_000
const COOKIE = 'staff_session'
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export interface ApprovalSettings {
  db: Db
  store: Store
  sessionSecret: string
  // The address staff use. Cookies are limited to HTTPS when it is HTTPS.
  url: string
  conversationUrl: (conversationId: number) => string
  now: () => Date
}

async function readForm(request: http.IncomingMessage): Promise<URLSearchParams> {
  let body = ''
  for await (const chunk of request) {
    body += chunk
    if (body.length > MAX_FORM_BYTES) throw new Error('The form is too large')
  }
  return new URLSearchParams(body)
}

export function approvalServer({ db, store, sessionSecret, url, conversationUrl, now }: ApprovalSettings): http.Server {
  const auth = staffAuth(db, sessionSecret, now)
  const cookieFlags = `Path=/; HttpOnly; SameSite=Lax${url.startsWith('https:') ? '; Secure' : ''}`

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

  async function handle(request: http.IncomingMessage, response: http.ServerResponse) {
    const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost')
    const send = (status: number, html: string) => {
      response.statusCode = status
      response.end(html)
    }
    const redirect = (to: string) => {
      response.statusCode = 303
      response.setHeader('location', to)
      response.end()
    }
    const post = request.method === 'POST'
    if (!post && request.method !== 'GET') return send(405, messagePage('Not possible', 'This address cannot be used that way.'))

    // Forms of other sites are refused, also the login form.
    const origin = request.headers.origin
    if (post && origin && URL.parse(origin)?.host !== request.headers.host) return send(403, messagePage('Refused', 'The form was sent from another site.'))
    const form = post ? await readForm(request) : new URLSearchParams()

    if (pathname === '/login') {
      // Only a path on this site, so that a link cannot send staff elsewhere after signing in.
      const wanted = (post ? form.get('next') : searchParams.get('next')) ?? '/'
      const next = /^\/(proposals\/[0-9a-f-]{36})?$/.test(wanted) ? wanted : '/'
      if (!post) return send(200, loginPage(next))
      const result = await auth.signIn(form.get('email') ?? '', form.get('password') ?? '')
      if (result === 'too_many') return send(429, loginPage(next, 'Too many attempts. Wait a minute and try again.'))
      if (result === 'wrong') return send(401, loginPage(next, 'The email or password is not correct.'))
      response.setHeader('set-cookie', `${COOKIE}=${result.session}; ${cookieFlags}`)
      return redirect(next)
    }

    const session = request.headers.cookie?.split(/;\s*/).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
    const staff = await auth.staffOf(session)
    if (!staff || !session) return post ? send(401, loginPage('/', 'Sign in again. Nothing was changed.')) : redirect(`/login?next=${encodeURIComponent(pathname)}`)
    const user = { email: staff.email, csrf: auth.csrfToken(session) }
    if (post && !auth.csrfMatches(session, form.get('csrf') ?? '')) return send(403, messagePage('Refused', 'The form is no longer valid. Go back, reload the page, and try again.', user))

    if (pathname === '/logout' && post) {
      response.setHeader('set-cookie', `${COOKIE}=; ${cookieFlags}; Max-Age=0`)
      return redirect('/login')
    }
    if (pathname === '/' && !post) {
      const [waiting, recent] = await Promise.all([
        db.query("select * from proposals where state = 'proposed' order by requested_at"),
        db.query("select * from proposals where state <> 'proposed' order by coalesce(decided_at, requested_at) desc limit 20"),
      ])
      return send(200, listPage(waiting.rows, recent.rows, user))
    }

    const [, folder, id, action] = pathname.split('/')
    const proposal = folder === 'proposals' && id && UUID.test(id) ? await getProposal(db, id) : null
    if (!proposal) return send(404, messagePage('Not found', 'There is no such refund request.', user))
    if (!action && !post) return send(200, proposalPage(await view(proposal), user))
    if (post && (action === 'approve' || action === 'reject')) {
      const reason = form.get('reason')?.trim().slice(0, 500) ?? ''
      if (action === 'reject' && !reason) return send(400, proposalPage(await view(proposal), user, 'Give a reason for rejecting.'))
      const result = action === 'approve' ? await approve(db, proposal.id, staff, now()) : await reject(db, proposal.id, staff, reason, now())
      if (result === 'done') return redirect(`/proposals/${proposal.id}`)
      return send(409, proposalPage(await view((await getProposal(db, proposal.id))!), user, 'This request is no longer waiting for a decision. Nothing was changed.'))
    }
    return send(404, messagePage('Not found', 'There is no such page.', user))
  }

  return http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.setHeader('cache-control', 'no-store')
    response.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
    response.setHeader('referrer-policy', 'same-origin')
    response.setHeader('x-content-type-options', 'nosniff')
    handle(request, response).catch((error) => {
      console.error('approval page:', (error as Error).message)
      if (!response.headersSent) response.statusCode = 500
      response.end(messagePage('Something went wrong', 'Nothing may have been changed. Reload the request to see its state.'))
    })
  })
}
