#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/f4f2a54c5bdb27a91d806beead67786f663129d1a2b6d2b0c1408c57a4d57cca/contract';
import endContract from '../../snapshots/f4f2a54c5bdb27a91d806beead67786f663129d1a2b6d2b0c1408c57a4d57cca/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  fn,
  lit,
  primaryKey,
  rawSql,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<never, End> {
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createSchema({ schema: 'public' }),
      this.createTable({
        schema: 'public',
        table: 'conversations',
        columns: [
          col('customer_id', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('session', 'int4', {
            notNull: true,
            default: lit(1),
            codecRef: { codecId: 'pg/int4@1' },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'conversations_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'jobs',
        columns: [
          col('attempts', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('conversation_id', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('id', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('kind', 'text', {
            notNull: true,
            default: lit('answer'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('proposal_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('run_after', 'timestamptz(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('state', 'text', {
            notNull: true,
            default: lit('queued'),
            codecRef: { codecId: 'pg/text@1' },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'jobs_pkey' }),
          checkExpression(
            'jobs_kind_check',
            sql`(kind = ANY (ARRAY['answer'::text, 'refund'::text]))`,
          ),
          checkExpression(
            'jobs_refund_has_proposal',
            sql`((kind = 'refund'::text) = (proposal_id IS NOT NULL))`,
          ),
          checkExpression(
            'jobs_state_check',
            sql`(state = ANY (ARRAY['queued'::text, 'running'::text, 'done'::text, 'failed'::text]))`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'messages',
        columns: [
          col('content', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('conversation_id', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('id', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('session', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'messages_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'model_calls',
        columns: [
          col('cached_tokens', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('duration_ms', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('id', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('input_tokens', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('output_tokens', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('run_id', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('served_by', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('stop_reason', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'model_calls_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'outbox',
        columns: [
          col('content', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('conversation_id', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('done_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('id', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('kind', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'outbox_pkey' }),
          checkExpression(
            'outbox_kind_check',
            sql`(kind = ANY (ARRAY['reply'::text, 'note'::text, 'open'::text, 'result'::text, 'reopen'::text]))`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'proposal_events',
        columns: [
          col('actor', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('at', 'timestamptz(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('detail', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('from_state', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('proposal_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('to_state', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'proposal_events_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'proposals',
        columns: [
          col('amount', 'numeric', { notNull: true, codecRef: { codecId: 'pg/numeric@1' } }),
          col('conversation_id', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('currency', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('customer_claim', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('customer_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('decided_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('decided_by', 'int8', { codecRef: { codecId: 'pg/int8number@1' } }),
          col('decision_note', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('item_title', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('line', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('medusa_refund_id', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('order_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('order_line_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('order_number', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('payment_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('quantity', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('reason', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('requested_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('run_id', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('staff_alerted_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('state', 'text', {
            notNull: true,
            default: lit('proposed'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('unanswered_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'proposals_pkey' }),
          checkExpression('proposals_amount_check', sql`(amount > (0)::numeric)`),
          checkExpression('proposals_quantity_check', sql`(quantity > 0)`),
          checkExpression(
            'proposals_reason_check',
            sql`(reason = ANY (ARRAY['damaged'::text, 'wrong_item'::text]))`,
          ),
          checkExpression(
            'proposals_state_check',
            sql`(state = ANY (ARRAY['proposed'::text, 'approved'::text, 'executing'::text, 'unknown'::text, 'executed'::text, 'rejected'::text, 'expired'::text, 'failed'::text]))`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'runs',
        columns: [
          col('code_version', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('conversation_id', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('id', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('model', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('session', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('stop_cause', 'text', { codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'runs_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'staff',
        columns: [
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('email', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('password_hash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'staff_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'tool_calls',
        columns: [
          col('duration_ms', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('id', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('input', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('is_error', 'bool', { notNull: true, codecRef: { codecId: 'pg/bool@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('result', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('run_id', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'tool_calls_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'webhook_events',
        columns: [
          col('content', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('conversation_id', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('customer_id', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('delivery_id', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('message_id', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8number@1' } }),
          col('processed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('received_at', 'timestamptz(6)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 6 } },
          }),
          col('run_id', 'int8', { codecRef: { codecId: 'pg/int8number@1' } }),
        ],
        constraints: [primaryKey(['message_id'], { name: 'webhook_events_pkey' })],
      }),
      this.addUnique({
        schema: 'public',
        table: 'staff',
        constraint: 'staff_email_key',
        columns: ['email'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'jobs',
        index: 'jobs_queued',
        columns: ['run_after'],
        extras: { where: sql`(state = 'queued'::text)` },
      }),
      this.createIndex({
        schema: 'public',
        table: 'messages',
        index: 'messages_history',
        columns: ['conversation_id', 'session', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'outbox',
        index: 'outbox_waiting',
        columns: ['conversation_id', 'id'],
        extras: { where: sql`(done_at IS NULL)` },
      }),
      this.createIndex({
        schema: 'public',
        table: 'proposal_events',
        index: 'proposal_events_proposal',
        columns: ['proposal_id', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'proposals',
        index: 'proposals_one_per_line',
        columns: ['order_line_id'],
        extras: {
          where: sql`(state <> ALL (ARRAY['failed'::text, 'expired'::text]))`,
          unique: true,
        },
      }),
      this.createIndex({
        schema: 'public',
        table: 'proposals',
        index: 'proposals_order',
        columns: ['order_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'proposals',
        index: 'proposals_state',
        columns: ['state', 'requested_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'webhook_events',
        index: 'webhook_events_waiting',
        columns: ['conversation_id', 'message_id'],
        extras: { where: sql`(processed_at IS NULL)` },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'jobs',
        foreignKey: {
          name: 'jobs_proposal_id_fkey',
          columns: ['proposal_id'],
          references: { schema: 'public', table: 'proposals', columns: ['id'] },
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'model_calls',
        foreignKey: {
          name: 'model_calls_run_id_fkey',
          columns: ['run_id'],
          references: { schema: 'public', table: 'runs', columns: ['id'] },
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'proposal_events',
        foreignKey: {
          name: 'proposal_events_proposal_id_fkey',
          columns: ['proposal_id'],
          references: { schema: 'public', table: 'proposals', columns: ['id'] },
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'proposals',
        foreignKey: {
          name: 'proposals_decided_by_fkey',
          columns: ['decided_by'],
          references: { schema: 'public', table: 'staff', columns: ['id'] },
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'proposals',
        foreignKey: {
          name: 'proposals_run_id_fkey',
          columns: ['run_id'],
          references: { schema: 'public', table: 'runs', columns: ['id'] },
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'tool_calls',
        foreignKey: {
          name: 'tool_calls_run_id_fkey',
          columns: ['run_id'],
          references: { schema: 'public', table: 'runs', columns: ['id'] },
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'webhook_events',
        foreignKey: {
          name: 'webhook_events_run_id_fkey',
          columns: ['run_id'],
          references: { schema: 'public', table: 'runs', columns: ['id'] },
        },
      }),
      // Added by hand: Prisma has no operation for a trigger.
      rawSql({
        id: 'trigger.proposal_events.append_only',
        label: 'Refuse changes to proposal_events',
        operationClass: 'additive',
        target: { id: 'postgres' },
        precheck: [{ description: 'proposal_events exists', sql: `select to_regclass('public.proposal_events') is not null as "result"` }],
        execute: [
          {
            description: 'function that refuses',
            sql: `create or replace function public.refuse_change() returns trigger language plpgsql as $$
begin
  raise exception 'proposal_events is append only';
end $$`,
          },
          {
            description: 'trigger before update or delete',
            sql: `create trigger proposal_events_append_only before update or delete on public.proposal_events
  for each row execute function public.refuse_change()`,
          },
        ],
        postcheck: [
          {
            description: 'the trigger is there and enabled',
            sql: `select exists (select 1 from pg_trigger where tgname = 'proposal_events_append_only' and tgrelid = to_regclass('public.proposal_events') and tgenabled <> 'D') as "result"`,
          },
        ],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
