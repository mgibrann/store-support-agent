create table staff (
  id bigserial primary key,
  email text not null unique,
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table proposals (
  -- Also the refund's idempotency key in Medusa.
  id uuid primary key,
  run_id bigint not null references runs (id),
  conversation_id integer not null,
  customer_id text not null,
  order_id text not null,
  order_number integer not null,
  order_line_id text not null,
  line integer not null,
  item_title text not null,
  payment_id text not null,
  quantity integer not null check (quantity > 0),
  amount numeric not null check (amount > 0),
  currency text not null,
  reason text not null check (reason in ('damaged', 'wrong_item')),
  customer_claim text not null,
  requested_at timestamptz not null,
  state text not null default 'proposed'
    check (state in ('proposed', 'approved', 'executing', 'unknown', 'executed', 'rejected', 'expired', 'failed')),
  decided_by bigint references staff (id),
  decided_at timestamptz,
  decision_note text,
  -- The last time a refund request got no answer. It may still go through.
  unanswered_at timestamptz,
  medusa_refund_id text,
  staff_alerted_at timestamptz
);
-- One refund per order line, also after a rejection (P7, P9).
create unique index proposals_one_per_line on proposals (order_line_id) where state not in ('failed', 'expired');
create index proposals_order on proposals (order_id);
create index proposals_state on proposals (state, requested_at);

create table proposal_events (
  id bigserial primary key,
  proposal_id uuid not null references proposals (id),
  from_state text,
  to_state text not null,
  actor text not null,
  detail text,
  at timestamptz not null default now()
);
create index proposal_events_proposal on proposal_events (proposal_id, id);

create function refuse_change() returns trigger language plpgsql as $$
begin
  raise exception 'proposal_events is append only';
end $$;
create trigger proposal_events_append_only before update or delete on proposal_events
  for each row execute function refuse_change();

alter table jobs add column kind text not null default 'answer' check (kind in ('answer', 'refund'));
alter table jobs add column proposal_id uuid references proposals (id);
alter table jobs add constraint jobs_refund_has_proposal check ((kind = 'refund') = (proposal_id is not null));

-- result: a refund's outcome, sent also when staff hold the conversation.
-- reopen: puts the conversation in front of staff, also when it was resolved.
alter table outbox drop constraint outbox_kind_check;
alter table outbox add constraint outbox_kind_check check (kind in ('reply', 'note', 'open', 'result', 'reopen'));
alter table outbox add column created_at timestamptz not null default now();
