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
- **The service** (`createGuardrailsService`, wired in `app.ts`): `checkInput(text)` (heuristics, then
  the optional LLM classifier), `scanContent(text)` (chunks and tool outputs), `refusal(text)`, and
  `newTurn(state?)`, whose `Turn` gives the chat `systemAppendix()` (marker rules, the per-process
  canary, a reminder when the message was flagged), `spotlight(kind, source, content)` (a per-request
  random boundary), `guardToolOutput(tool, content)` (withholds a `block`), `outputGuard()`
  and `leakRefusal()`. `Turn.state` (boundary, canary, flagged, language, allowedEmails) is what a confirmation must restore.
- **Prompt traceability** (`guardrails.template.ts`): the text added to the system prompt is a versioned
  template (`APPENDIX_VERSION`, `{{boundary}}`, `{{canary}}`, a reminder for flagged messages).
  `promptTrace` is the version and sha256 of that template plus every other fixed text of the layer
  (withheld notice, refusals). Chat combines it with the prompt template's hash, so a stored answer's hash
  still names everything the model was told. Per-request values (canary, markers) are not hashed.
- **Optional LLM classifier** (`guardrails.classifier.ts`, `GUARDRAILS_LLM_CLASSIFIER=on`): the
  configured small model with a dedicated prompt and Ollama structured output (`format`), temperature 0,
  120 tokens, own timeout; returns `{ injection, confidence, reason }`. A confident "injection" moves
  the decision one step (allow to flag, flag to block). Any failure or timeout keeps the heuristic
  result and logs a warning (fails OPEN). Off by default and in tests. NOT Llama Guard (ADR 0003).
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
- **Held-out set** (`holdout.cases.json`, `guardrails.holdout.test.ts`): written blind; never tune a rule
  against it (see the header of the test). It prints its own confusion matrix and asserts weak floors.
- **Depends on**: `llm` (types, for the classifier). **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/guardrails`.
