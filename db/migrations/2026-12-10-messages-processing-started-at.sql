-- Stale-claim sweep for `messages` stuck in 'queued' (see
-- lib/services/recovery-dispatch.ts, sweepStaleQueuedMessages).
--
-- processing_started_at is set when the retry worker claims a pending row
-- (pending -> queued). Rows inserted directly as 'queued' (first attempts,
-- webhook dispatch) leave it null and are judged by created_at instead.
-- A row queued for more than 15 minutes is marked failed with
-- error_message = 'stale_claim' (never re-queued: the send may have reached
-- Meta before the worker died).
--
-- Apply BEFORE deploying the code change. The code tolerates the column being
-- missing (the sweep is skipped and claims fall back to the old update), so
-- the order is not breaking.

alter table public.messages
  add column if not exists processing_started_at timestamptz;

create index if not exists idx_messages_queued_processing
  on public.messages (processing_started_at, created_at)
  where status = 'queued';
