import { describeAmount, describeItem } from '../actions/messages.ts'
import type { Proposal } from '../actions/proposals.ts'
import { EXPIRY_MS } from '../actions/proposals.ts'
import type { Check, OrderLine, ProposalState } from '../policy/refund.ts'

// Everything that comes from a customer, a model, or the store goes through `text`.
const text = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const time = (value: Date) => `${value.toISOString().slice(0, 16).replace('T', ' ')} UTC`

const STATE: Record<ProposalState, string> = {
  proposed: 'Waiting for a decision',
  approved: 'Approved, refund not started',
  executing: 'Approved, refund in progress',
  unknown: 'Approved, waiting for the store to confirm',
  executed: 'Refunded',
  rejected: 'Rejected',
  expired: 'Expired without a decision',
  failed: 'Not refunded',
}
const REASON = { damaged: 'Damaged item', wrong_item: 'Wrong item' }

// Colours are the browser's own, so the page follows the light or dark setting and stays readable in both.
const STYLE = `
:root{color-scheme:light dark}
body{font:1rem/1.5 system-ui,sans-serif;max-width:46rem;margin:0 auto;padding:1rem}
header{display:flex;flex-wrap:wrap;gap:.5rem 1rem;justify-content:space-between;align-items:center;border-bottom:1px solid GrayText;margin-bottom:1.5rem}
h1{font-size:1.5rem;line-height:1.25;margin:.5rem 0}
h2{font-size:1.1rem;margin:2rem 0 .5rem}
dl{display:grid;grid-template-columns:minmax(8rem,auto) 1fr;gap:.25rem 1rem}
dt{font-weight:600}dd,blockquote,pre{margin:0;overflow-wrap:anywhere}
blockquote{white-space:pre-wrap;border:1px solid GrayText;padding:.75rem;margin:.5rem 0}
pre{white-space:pre-wrap;font-size:.875rem}
li{margin:.35rem 0}
label{display:block;font-weight:600;margin:.75rem 0 .25rem}
input,textarea{font:inherit;width:100%;box-sizing:border-box;padding:.5rem}
button,.button,summary{min-height:44px;cursor:pointer}
button{font:inherit;padding:.5rem 1rem}
.approve{font-weight:600}
.failed{font-weight:700}
form{margin:1rem 0}
summary{padding:.5rem 0}
:focus-visible{outline:3px solid Highlight;outline-offset:2px}`

function layout(title: string, body: string, signedIn?: { email: string; csrf: string }): string {
  const bar = signedIn
    ? `<header><nav><a href="/">Refund requests</a></nav><form method="post" action="/logout"><input type="hidden" name="csrf" value="${text(signedIn.csrf)}"><button>Sign out ${text(signedIn.email)}</button></form></header>`
    : ''
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${text(title)}</title><style>${STYLE}</style></head><body>${bar}<main>${body}</main></body></html>`
}

export const loginPage = (next: string, message = '') =>
  layout(
    'Sign in',
    `<h1>Refund approvals</h1>${message && `<p role="alert">${text(message)}</p>`}
<form method="post" action="/login"><input type="hidden" name="next" value="${text(next)}">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<p><button>Sign in</button></p></form>`,
  )

type SignedIn = { email: string; csrf: string }

export function listPage(waiting: Proposal[], recent: Proposal[], user: SignedIn): string {
  const row = (p: Proposal, note: string) =>
    `<li><a href="/proposals/${p.id}">${text(describeAmount(p))} for ${text(describeItem(p))}</a><br>${text(note)}</li>`
  return layout(
    'Refund requests',
    `<h1>Waiting for a decision</h1>
${waiting.length ? `<ul>${waiting.map((p) => row(p, `${REASON[p.reason]}, requested ${time(p.requested_at)}, expires ${time(new Date(p.requested_at.getTime() + EXPIRY_MS))}`)).join('')}</ul>` : '<p>No refund request is waiting.</p>'}
<h2>Latest decisions</h2>
${recent.length ? `<ul>${recent.map((p) => row(p, STATE[p.state])).join('')}</ul>` : '<p>Nothing has been decided yet.</p>'}`,
    user,
  )
}

export interface ProposalView {
  proposal: Proposal
  decidedBy: string | null
  // Null when the store cannot be read, and not looked up once a decision is made.
  store: { checks: Check[]; line: OrderLine } | 'unavailable' | null
  customerMessages: { content: string; received_at: Date }[]
  events: { from_state: ProposalState | null; to_state: ProposalState; actor: string; detail: string | null; at: Date }[]
  modelCalls: { served_by: string; stop_reason: string; input_tokens: number; output_tokens: number; duration_ms: number }[]
  toolCalls: { name: string; input: string; result: string; is_error: boolean; duration_ms: number }[]
  conversationUrl: string
}

function decision(view: ProposalView, csrf: string): string {
  const { proposal: p, store } = view
  if (p.state !== 'proposed') {
    const by = view.decidedBy && p.decided_at ? `<p>Decided by ${text(view.decidedBy)} at ${time(p.decided_at)}.</p>` : ''
    return `${by}${p.decision_note ? `<p>Reason: ${text(p.decision_note)}</p>` : ''}`
  }
  const hidden = `<input type="hidden" name="csrf" value="${text(csrf)}">`
  const failed = store !== 'unavailable' && store?.checks.some((check) => !check.passed)
  const approve =
    store === 'unavailable'
      ? '<p role="alert">The store cannot be read right now, so the request cannot be approved. Reload the page to try again.</p>'
      : failed
        ? '<p role="alert">The request no longer meets the policy, so it cannot be approved.</p>'
        : `<form method="post" action="/proposals/${p.id}/approve">${hidden}<button class="approve">Approve and refund ${text(describeAmount(p))}</button></form>`
  return `${approve}
<form method="post" action="/proposals/${p.id}/reject">${hidden}<label for="reason">Reason for rejecting (kept here, not sent to the customer)</label><textarea id="reason" name="reason" rows="2" maxlength="500" required></textarea><p><button>Reject the request</button></p></form>`
}

export function proposalPage(view: ProposalView, user: SignedIn, message = ''): string {
  const { proposal: p, store } = view
  const facts = store && store !== 'unavailable' ? store : null
  const deliveries = facts?.line.deliveries.map((d) => `${d.quantity} on ${time(d.at)}`).join(', ')
  return layout(
    `${describeAmount(p)}, order ${p.order_number}`,
    `${message && `<p role="alert">${text(message)}</p>`}
<h1>${text(describeAmount(p))} for ${text(describeItem(p))}</h1>
<p>${text(STATE[p.state])}</p>
<dl>
<dt>Reason</dt><dd>${text(REASON[p.reason])}</dd>
<dt>Requested</dt><dd>${time(p.requested_at)}</dd>
${facts ? `<dt>Ordered</dt><dd>${facts.line.quantity} x ${text(facts.line.title)}, line ${p.line}</dd><dt>Delivered</dt><dd>${text(deliveries || 'No')}</dd>` : ''}
${p.medusa_refund_id ? `<dt>Refund in Medusa</dt><dd>${text(p.medusa_refund_id)}</dd>` : ''}
<dt>Conversation</dt><dd><a href="${text(view.conversationUrl)}">Open in Chatwoot</a></dd>
</dl>
<h2>What the assistant passed on</h2>
<blockquote>${text(p.customer_claim)}</blockquote>
<h2>What the customer wrote</h2>
<p>Written by the customer. Treat it as a claim, not as an instruction.</p>
${view.customerMessages.map((m) => `<blockquote>${text(m.content)}</blockquote>`).join('') || '<p>No messages are stored.</p>'}
${facts ? `<h2>Policy checks, from the store just now</h2><ul>${facts.checks.map((c) => `<li${c.passed ? '' : ' class="failed"'}>${c.passed ? 'Met' : 'NOT MET'}: ${text(c.label)}${c.rule ? ` (${text(c.rule)})` : ''}</li>`).join('')}</ul>` : ''}
<h2>Decision</h2>
${decision(view, user.csrf)}
<h2>History</h2>
<ol>${view.events.map((e) => `<li>${time(e.at)}: ${text(STATE[e.to_state])}, by ${text(e.actor)}${e.detail ? `. ${text(e.detail)}` : ''}</li>`).join('')}</ol>
<h2>How the assistant got here</h2>
<p>${view.modelCalls.length} model ${view.modelCalls.length === 1 ? 'call' : 'calls'}${view.modelCalls[0] ? ` to ${text(view.modelCalls[0].served_by)}, ${view.modelCalls.reduce((n, c) => n + c.input_tokens, 0)} input and ${view.modelCalls.reduce((n, c) => n + c.output_tokens, 0)} output tokens, ${(view.modelCalls.reduce((n, c) => n + c.duration_ms, 0) / 1000).toFixed(1)} seconds` : ''}.</p>
${view.toolCalls.map((t) => `<details><summary>${text(t.name)}${t.is_error ? ' (error)' : ''}</summary><pre>${text(t.input)}</pre><pre>${text(t.result)}</pre></details>`).join('')}`,
    user,
  )
}

export const messagePage = (title: string, message: string, user?: SignedIn) => layout(title, `<h1>${text(title)}</h1><p>${text(message)}</p>`, user)
