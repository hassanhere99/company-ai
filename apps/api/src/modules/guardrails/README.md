# guardrails

Checks around the model: is this text trying to take over the assistant? Pure functions, no
tables, no I/O. Decisions are recorded by the caller through `modules/audit`.

- **Public API** (`index.ts`): `scan(text, thresholds)` returns `{ decision: allow | flag | block,
score, hits }`; `decide(score, thresholds)`; `detectReplyLanguage`, `refusalFor`,
  `leakRefusalFor` (English, Roman Urdu, Urdu script).
- **How it decides** (`guardrails.normalise.ts`, `guardrails.rules.ts`, `guardrails.detect.ts`):
  the text is normalised on a copy (NFKC, invisible and bidi characters removed, Cyrillic/Greek
  look-alikes folded, whitespace collapsed, base64 runs of 24+ characters decoded and checked too),
  then scored by weighted rules in English, Roman Urdu/Hindi, Devanagari and Urdu script. Each rule
  counts once. Flag at 4, block at 8 by default; a hit inside decoded text adds 2.
- **Output** (`guardrails.redact.ts`, `guardrails.output.ts`): `createOutputGuard({ canary,
allowedEmails })` wraps the model's stream. `push(delta)` returns the text that is safe to send
  now; `flush()` returns the held-back tail at the end. Stage 1 stops the stream if the canary
  appears (across token boundaries); stage 2 redacts emails, PK phones (+92/03xx), CNICs, PK IBANs
  and Luhn-valid card numbers, holding back a ~40 character tail so a pattern split across tokens is
  still caught. The caller's own email is kept. Salary figures are NOT redacted (see LAYER-6).
  The streaming result equals redacting the whole text at once, for every possible split (tested).
- **Tests as data**: `redteam.cases.ts` (attacks) and `benign.cases.ts` (legitimate texts that
  must not be blocked). Add a case there and `guardrails.eval.test.ts` runs it; it prints a
  confusion matrix and asserts at least 90% detection and zero benign blocks.
- **Depends on**: nothing. **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/guardrails`.
