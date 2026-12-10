import type { SseEvent } from '@company-ai/contracts';
import type { AuditService } from '../audit/index.js';
import type { Turn } from '../guardrails/index.js';
import { recordGuardrail, type GuardrailAuditContext } from './chat.guardrails.js';

/** The words of an answer, each with the whitespace after it: how a model's output arrives. */
export function toTokens(text: string): string[] {
  return text.match(/\S+\s*/g) ?? [];
}

/**
 * Send a stored answer to this client as `token` events, through THIS request's output guard: the
 * canary check and the PII redaction run on a replay exactly as on a live answer, with this asker's
 * own allowed emails. Returns the text that was sent.
 */
export async function* replayThroughGuard(
  turn: Turn,
  audit: Pick<AuditService, 'record'>,
  ctx: GuardrailAuditContext,
  answer: string,
): AsyncGenerator<SseEvent, string> {
  const out = turn.outputGuard();
  let sent = '';
  let leaked = false;
  for (const word of toTokens(answer)) {
    const piece = out.push(word);
    if (piece.text) {
      sent += piece.text;
      yield { event: 'token', data: { text: piece.text } };
    }
    if (piece.leaked) {
      leaked = true;
      break;
    }
  }
  if (leaked) {
    const refusal = turn.leakRefusal();
    await recordGuardrail(audit, ctx, 'output', {
      decision: 'denied',
      reason: 'system_prompt_leak',
      args: { stage: 'cache_replay' },
    });
    sent += refusal;
    yield { event: 'token', data: { text: refusal } };
    return sent;
  }
  const tail = out.flush();
  if (tail) {
    sent += tail;
    yield { event: 'token', data: { text: tail } };
  }
  const redacted = Object.entries(out.counts).filter(([, n]) => n > 0);
  if (redacted.length > 0) {
    await recordGuardrail(audit, ctx, 'output', {
      decision: 'allowed',
      reason: 'pii_redacted',
      args: Object.fromEntries(redacted),
    });
  }
  return sent;
}
