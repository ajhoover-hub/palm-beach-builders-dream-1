// Shared stand-in for the email tables and pgmq queues in
// supabase/migrations/20260603215630_email_infra.sql.
// Both edge functions and the test process reload this file on every operation
// so a suppression written by one process is visible to the next.

export interface QueueMessage {
  msg_id: number
  read_ct: number
  message: Record<string, unknown>
  enqueued_at: string
  invisible_until: number | null
}

export interface EmailState {
  tables: Record<string, Record<string, unknown>[]>
  queues: Record<string, QueueMessage[]>
  sends: Record<string, unknown>[]
  nextId: number
  // When set, read_email_batch adds this address to suppressed_emails while
  // claiming a queued message for that recipient, before the batch is returned.
  suppressOnClaim: string | null
}

export function freshState(): EmailState {
  return {
    tables: {
      email_send_state: [
        {
          id: 1,
          retry_after_until: null,
          batch_size: 10,
          send_delay_ms: 0,
          auth_email_ttl_minutes: 15,
          transactional_email_ttl_minutes: 60,
          updated_at: new Date().toISOString(),
        },
      ],
      email_send_log: [],
      suppressed_emails: [],
      email_unsubscribe_tokens: [],
    },
    queues: {
      auth_emails: [],
      transactional_emails: [],
      auth_emails_dlq: [],
      transactional_emails_dlq: [],
    },
    sends: [],
    nextId: 1,
    suppressOnClaim: null,
  }
}

export function loadState(path: string): EmailState {
  return JSON.parse(Deno.readTextFileSync(path)) as EmailState
}

export function saveState(path: string, state: EmailState): void {
  const tmp = `${path}.tmp`
  Deno.writeTextFileSync(tmp, JSON.stringify(state))
  Deno.renameSync(tmp, path)
}

export function enqueueEmail(
  state: EmailState,
  queueName: string,
  payload: Record<string, unknown>,
): number {
  const msgId = state.nextId++
  if (!state.queues[queueName]) state.queues[queueName] = []
  state.queues[queueName].push({
    msg_id: msgId,
    read_ct: 0,
    message: payload,
    enqueued_at: new Date().toISOString(),
    invisible_until: null,
  })
  return msgId
}

export function expireVisibility(state: EmailState): void {
  for (const queue of Object.values(state.queues)) {
    for (const message of queue) message.invisible_until = null
  }
}

export function queueTargets(state: EmailState, queueName: string): string[] {
  return (state.queues[queueName] ?? []).map((message) => String(message.message.to ?? ""))
}
