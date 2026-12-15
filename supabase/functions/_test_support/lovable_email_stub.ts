// Records the message the worker passes to the provider send.
// The real call is sendLovableEmail(message, { apiKey, sendUrl }) in
// supabase/functions/process-email-queue/index.ts.
import { loadState, saveState } from "./state.ts"

export async function sendLovableEmail(
  message: Record<string, unknown>,
  _options?: { apiKey?: string; sendUrl?: string },
): Promise<void> {
  const path = Deno.env.get("EMAIL_TEST_STATE_PATH")
  if (!path) throw new Error("EMAIL_TEST_STATE_PATH is not set")
  const state = loadState(path)
  state.sends.push({
    to: message.to ?? null,
    from: message.from ?? null,
    subject: message.subject ?? null,
    purpose: message.purpose ?? null,
    label: message.label ?? null,
    message_id: message.message_id ?? null,
  })
  saveState(path, state)
}
