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
- **Tests as data**: `redteam.cases.ts` (attacks) and `benign.cases.ts` (legitimate texts that
  must not be blocked). Add a case there and `guardrails.eval.test.ts` runs it; it prints a
  confusion matrix and asserts at least 90% detection and zero benign blocks.
- **Depends on**: nothing. **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/guardrails`.
