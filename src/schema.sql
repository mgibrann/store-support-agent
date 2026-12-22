create table if not exists conversations (
  id integer primary key,
  customer_id text,
  session integer not null default 1
);

create table if not exists runs (
  id bigserial primary key,
  conversation_id integer not null,
  session integer not null,
  model text not null,
  code_version text not null,
  stop_cause text,
  created_at timestamptz not null default now()
);

create table if not exists webhook_events (
  message_id bigint primary key,
  delivery_id text,
  conversation_id integer not null,
  customer_id text,
  content text not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  run_id bigint references runs (id)
);
create index if not exists webhook_events_waiting on webhook_events (conversation_id, message_id) where processed_at is null;

create table if not exists jobs (
  id bigserial primary key,
  conversation_id integer not null,
  run_after timestamptz not null default now(),
  attempts integer not null default 0,
  state text not null default 'queued' check (state in ('queued', 'running', 'done', 'failed'))
);
create index if not exists jobs_queued on jobs (run_after) where state = 'queued';

-- json, not jsonb: the provider must get each message back exactly as it was received.
create table if not exists messages (
  id bigserial primary key,
  conversation_id integer not null,
  session integer not null,
  content json not null
);
create index if not exists messages_history on messages (conversation_id, session, id);

create table if not exists model_calls (
  id bigserial primary key,
  run_id bigint not null references runs (id),
  served_by text,
  stop_reason text not null,
  input_tokens integer,
  cached_tokens integer,
  output_tokens integer,
  duration_ms integer not null
);

create table if not exists tool_calls (
  id bigserial primary key,
  run_id bigint not null references runs (id),
  name text not null,
  input text not null,
  result text not null,
  is_error boolean not null,
  duration_ms integer not null
);

-- What is to be sent, saved before it is sent: a retry sends what is left without running the agent again.
create table if not exists outbox (
  id bigserial primary key,
  conversation_id integer not null,
  kind text not null check (kind in ('reply', 'note', 'open')),
  content text not null,
  done_at timestamptz
);
create index if not exists outbox_waiting on outbox (conversation_id, id) where done_at is null;
