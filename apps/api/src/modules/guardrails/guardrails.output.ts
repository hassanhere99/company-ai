import { createStreamRedactor, type PiiCounts, type RedactOptions } from './guardrails.redact.js';

export interface OutputGuard {
  /**
   * Add the next piece of the model's answer. `text` is what may be sent to the client now. When
   * `leaked` is true the canary appeared: `text` is the safe part before it, nothing after it was
   * released, and the caller must stop reading the model and answer with a refusal.
   */
  push(delta: string): { text: string; leaked: boolean };
  /** The model finished: everything still held back, redacted. */
  flush(): string;
  readonly counts: PiiCounts;
}

export interface OutputGuardOptions extends RedactOptions {
  /** The secret that must never be spoken (matched case-insensitively). */
  canary: string;
}

/**
 * Two stages on the model's stream: first the canary check, then PII redaction. The canary stage
 * holds back the last `canary.length - 1` characters, so a canary split across tokens ("ACME-CAN" +
 * "ARY-1234...") is still seen whole before any of it is released.
 */
export function createOutputGuard({ canary, ...redact }: OutputGuardOptions): OutputGuard {
  const needle = canary.toLowerCase();
  const redactor = createStreamRedactor(redact);
  let held = '';
  let leaked = false;

  return {
    counts: redactor.counts,
    push(delta) {
      if (leaked) return { text: '', leaked: true };
      held += delta;
      const at = held.toLowerCase().indexOf(needle);
      if (at >= 0) {
        leaked = true;
        const before = held.slice(0, at);
        held = '';
        return { text: redactor.push(before) + redactor.flush(), leaked: true };
      }
      const safeLength = held.length - (needle.length - 1);
      if (safeLength <= 0) return { text: '', leaked: false };
      const release = held.slice(0, safeLength);
      held = held.slice(safeLength);
      return { text: redactor.push(release), leaked: false };
    },
    flush() {
      if (leaked) return '';
      const rest = held;
      held = '';
      return redactor.push(rest) + redactor.flush();
    },
  };
}
