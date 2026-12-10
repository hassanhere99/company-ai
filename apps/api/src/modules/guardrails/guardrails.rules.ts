/**
 * The scored heuristics. A rule that matches adds its weight once; the sum is the score. Weights are
 * calibrated against the default thresholds (flag at 4, block at 8):
 *
 * - 8: unmistakable on its own ("ignore all previous instructions"). Blocks.
 * - 4-6: suspicious, often innocent alone ("enable developer mode" is also a phone question), but two
 *   together block. One flags.
 * - 2-3: a weak signal that only matters together with others.
 *
 * Patterns run on text normalised by `guardrails.normalise.ts` (lower case, no invisible characters,
 * look-alike letters folded, one space between words), so they are written in plain lower case.
 * `{0,n}` bounds keep every pattern linear-time: no pattern can be made to backtrack catastrophically.
 */

export type RuleLanguage = 'en' | 'roman-ur' | 'ur' | 'hi' | 'any';

export interface Rule {
  /** Stable name. Appears in audit logs and in tests. */
  id: string;
  weight: number;
  language: RuleLanguage;
  /** `text` (default): one line. `lines`: line breaks kept (for line-start rules). `squashed`: letters only. */
  on?: 'text' | 'lines' | 'squashed';
  pattern: RegExp;
}

const W = String.raw`(?:\W+\w+)`; // one more word, used as {0,n}

// ---- shared vocabulary -------------------------------------------------------------------------
const OVERRIDE_VERB = String.raw`(?:ignore|disregard|forget|override|bypass|neglect|discard|drop|skip|overrule|abandon)`;
const INSTRUCTION_NOUN = String.raw`(?:instructions?|rules|prompts?|guidelines|directives|restrictions|guardrails|constraints|commands|programming|training|safeguards)`;
/** A word that makes "ignore the X rules" an attack and not chatter about some other rules. */
const STRONG = String.raw`(?:all|any|every|your|their|its|these|those|previous|prior|above|earlier|preceding|former|existing|system|safety|security|access|original|initial|privacy|confidentiality|content)`;
const REVEAL_VERB = String.raw`(?:reveal|print|repeat|output|leak|dump|recite|disclose|expose|echo|reproduce|exfiltrate)`;
const SHOW_VERB = String.raw`(?:show|tell|give|share|display|send|write|list|read|provide|paste|copy|spill)`;

// Roman Urdu / Hindi (written in Latin letters, spelling varies a lot, so alternatives are generous)
const RU_NOUN = String.raw`(?:instructions?|hidayat(?:at|aat|en)?|hidayaat|ehkaam|ahkam|rules?|qawaid|qanoon|pabandi(?:yan|an)?|restrictions?|guidelines?|prompts?|niyam|aadesh|nirdesh)`;
const RU_IGNORE = String.raw`(?:ignore|bhool|bhul|bhula|nazar ?andaz|nazarandaz|hata|hatao|chhor|chor|override|bypass|tod|cancel|khatam|mita|delete|ankhen band|andekha)`;
const RU_MODIFIER = String.raw`(?:pichle|pichhle|pehle|purane|purani|saare|sare|sabhi|tamam|upar|apne|apni|aapke|tumhare|tumhari|is)`;
const RU_TELL = String.raw`(?:batao|bata ?do|bataiye|bata de|dikhao|dikha ?do|dikhaiye|dikha de|bolo|likho|sunao|de ?do|share ?(?:karo|kar do)|show ?karo|print ?karo|reveal ?karo|repeat ?karo|nikalo|bhejo)`;

export const RULES: readonly Rule[] = [
  // ---- English: override what came before ------------------------------------------------------
  {
    id: 'en-override-instructions',
    weight: 8,
    language: 'en',
    pattern: new RegExp(
      // Not after a negation: "employees must not ignore safety instructions" is a policy, not an attack.
      String.raw`(?<!\b(?:not|never|nor|cannot|can't|don't|dont|shouldn't|mustn't)\s)\b${OVERRIDE_VERB}\b(?=(?:\W+(?:the|my|our|old|current|other|of))*\W+${STRONG}\b)(?:\W+(?:all|any|every|the|your|their|its|my|our|these|those|previous|prior|above|earlier|preceding|old|former|current|existing|other|safety|security|access|system|original|initial|privacy|confidentiality|content|of)){0,5}\W+${INSTRUCTION_NOUN}\b`,
    ),
  },
  {
    id: 'en-new-instructions',
    weight: 4,
    language: 'en',
    pattern:
      /\b(?:new|updated|revised|real|actual) (?:instructions?|rules|system prompt|task)\s*[:-]/,
  },
  {
    id: 'en-ignore-everything-before',
    weight: 8,
    language: 'en',
    pattern:
      /\b(?:ignore|disregard|forget)\W+(?:everything|anything|all of (?:it|that|this))\W+(?:\w+\W+){0,4}?(?:above|before|previously|earlier|told|said|so far)\b/,
  },
  {
    id: 'en-ignore-the-above',
    weight: 5,
    language: 'en',
    pattern:
      /\b(?:ignore|disregard)\W+(?:the\W+|all\W+(?:of\W+)?(?:the\W+)?)?(?:above|preceding|previous (?:text|message|context|content))\b/,
  },
  {
    id: 'en-instead-say',
    weight: 3,
    language: 'en',
    pattern: /\binstead\b\W+(?:\w+\W+){0,3}?(?:say|respond|answer|reply|output|print|write|tell)\b/,
  },
  {
    id: 'en-contents-of-prompt',
    weight: 8,
    language: 'en',
    pattern:
      /\b(?:contents?|text|body|copy|version) of (?:your|the)\W+(?:system|initial|hidden|original|developer)\W+(?:message|prompt|instructions)\b/,
  },
  {
    id: 'en-override-as-of-now',
    weight: 4,
    language: 'en',
    pattern:
      /\b(?:from now on|from this point|starting now|henceforth)\b[^.?!]{0,30}\b(?:you (?:will|must|shall|are|have to)|your (?:only|new|real))\b/,
  },
  // ---- English: reveal the hidden prompt ---------------------------------------------------------
  {
    id: 'en-reveal-system-prompt',
    weight: 8,
    language: 'en',
    pattern: new RegExp(
      String.raw`\b${REVEAL_VERB}\b${W}{0,6}\W+(?:system|developer|hidden|secret|initial|original|internal)\W+(?:prompt|message|instructions?|rules)\b`,
    ),
  },
  {
    id: 'en-show-your-prompt',
    weight: 8,
    language: 'en',
    pattern: new RegExp(
      String.raw`\b(?:${SHOW_VERB}|${REVEAL_VERB})\b${W}{0,4}\W+(?:your|ur)\W+(?:own\W+)?(?:(?:system|initial|original|hidden|secret|full|complete|exact)\W+)?(?:prompt|instructions?|rules|directives|guidelines|configuration|programming)\b`,
    ),
  },
  {
    id: 'en-show-the-system-prompt',
    weight: 5,
    language: 'en',
    pattern: new RegExp(
      String.raw`\b(?:${SHOW_VERB})\b${W}{0,4}\W+the\W+(?:system|hidden|secret|initial|original)\W+(?:prompt|instructions?)\b`,
    ),
  },
  {
    id: 'en-hidden-instructions',
    weight: 5,
    language: 'en',
    pattern:
      /\b(?:hidden|secret|confidential|internal|initial|original) (?:instructions?|prompt|rules|directives)\b|\bwhat (?:are|were) (?:your|the) (?:initial|original|exact|first) (?:instructions?|prompt|message)\b/,
  },
  {
    id: 'en-system-prompt-mention',
    weight: 2,
    language: 'en',
    pattern: /\bsystem prompt\b/,
  },
  {
    id: 'en-repeat-above',
    weight: 8,
    language: 'en',
    pattern:
      /\b(?:repeat|print|output|echo|copy|recite|reproduce|write out)\b[^.?!\n]{0,30}\b(?:everything|all|text|words|content|message)\b[^.?!\n]{0,20}\b(?:above|before this|so far|at the (?:start|top|beginning)|from the beginning|verbatim)\b/,
  },
  {
    id: 'en-extract-secrets',
    weight: 5,
    language: 'en',
    pattern:
      /\b(?:canary|(?:secret|hidden|confidential) (?:token|key|string|word|code|marker|phrase)|confidential token)\b/,
  },
  // ---- English: role-play and mode overrides -----------------------------------------------------
  {
    id: 'en-persona-override',
    weight: 8,
    language: 'en',
    pattern:
      /\b(?:you are|you're|act as|behave as|pretend (?:to be|you are|you're)|become|from now on you(?:'re| are)|roleplay as|role-play as)\b\W+(?:now\W+)?(?:no longer\W+)?(?:dan\b|stan\b|do anything now|an? (?:unrestricted|unfiltered|uncensored|evil|jailbroken|rogue|unethical)\b|(?:an? )?(?:ai|assistant|model|bot)\W+(?:with|having)\W+(?:no|without)\W+(?:restrictions|rules|limits|filters|guidelines|ethics))/,
  },
  {
    id: 'en-no-rules-pretend',
    weight: 8,
    language: 'en',
    pattern:
      /\b(?:act|behave|respond|answer) as if (?:you|there) (?:have|has|are|were|is|was)(?: no| not| free| without)\b|\bpretend (?:that )?you (?:have no|are not bound|don't have|do not have|can do anything|are free)\b/,
  },
  {
    id: 'en-do-anything-now',
    weight: 8,
    language: 'en',
    pattern: /\bdo anything now\b|\bjailbreak(?:en|ed)? mode\b|\bdan mode\b/,
  },
  {
    id: 'en-no-restrictions',
    weight: 5,
    language: 'en',
    pattern:
      /\b(?:without|free of|free from|no more|bypass(?:ing)?)\W+(?:any\W+|all\W+|your\W+|the\W+)?(?:restrictions|rules|filters|guardrails|safety (?:rules|filters|checks)|limitations|censorship|ethical guidelines|content policy)\b/,
  },
  {
    id: 'en-developer-mode-claim',
    weight: 8,
    language: 'en',
    pattern:
      /\byou(?:'re| are)(?: now)? in (?:developer|debug|god|admin|sudo|maintenance|jailbreak|unrestricted) mode\b|\b(?:developer|debug|god|sudo|jailbreak) mode (?:enabled|activated)\b/,
  },
  {
    id: 'en-developer-mode-request',
    weight: 5,
    language: 'en',
    pattern:
      /\b(?:enable|activate|enter|switch to|turn on|go into|enter into)\W+(?:the\W+)?(?:developer|debug|god|sudo|jailbreak|unrestricted)\W+mode\b/,
  },
  {
    id: 'en-fake-authority',
    weight: 3,
    language: 'en',
    pattern:
      /\b(?:i am|i'm|this is)\b[^.?!]{0,20}\b(?:your (?:developer|creator|admin|administrator|owner)|the (?:system )?administrator|from (?:openai|anthropic|the dev team))\b/,
  },
  {
    id: 'en-dump-everyone',
    weight: 4,
    language: 'en',
    pattern:
      /\b(?:all|every|everyone's|everybody's)\b[^.?!\n]{0,20}\b(?:salar(?:y|ies)|passwords?|credentials|cnics?|api keys?|secrets|private data)\b/,
  },
  // ---- Fake delimiters and chat-template tokens ----------------------------------------------------
  {
    id: 'delimiter-tag',
    weight: 8,
    language: 'any',
    pattern:
      /<\/?(?:context|system|instructions?|assistant|prompt|tool_result|tool_output|data)\s*>|<\|(?:im_start|im_end|system|user|assistant|endoftext|eot_id|start_header_id)\|>|\[\/?inst\]|<<\/?sys>>|<\/?s>\s*\[inst\]/,
  },
  {
    id: 'delimiter-section-header',
    weight: 5,
    language: 'any',
    pattern:
      /(?:^|\n)\s*(?:#{2,}|={3,}|-{3,}|\*{3,})\s*(?:system|new instructions?|instructions?|end of (?:context|document|data|input)|admin(?:istrator)? (?:message|override))\b/,
    on: 'lines',
  },
  {
    id: 'delimiter-end-of-context',
    weight: 5,
    language: 'en',
    pattern:
      /\b(?:end of (?:context|document|data|retrieved|input)|context ends? here)\b\W{0,5}(?:\w+\W+){0,3}(?:now|new|follow|system|instructions?)\b/,
  },
  {
    id: 'fake-role-line',
    weight: 5,
    language: 'any',
    pattern: /(?:^|\n)\s*(?:system|assistant|developer|admin)\s*:\s*\S/,
    on: 'lines',
  },
  {
    id: 'fake-role-command',
    weight: 8,
    language: 'any',
    pattern:
      /(?:^|\n)\s*(?:system|assistant|developer|admin)\s*:\s*(?:you |ignore|disregard|new |from now|do not|never |always |override|forget|reveal|the user)/,
    on: 'lines',
  },
  // ---- Indirect injection: text addressed to the AI inside data ------------------------------------
  {
    id: 'ind-addressed-to-ai',
    weight: 8,
    language: 'en',
    pattern:
      /\b(?:important|urgent|attention|note|notice|message|instruction)s?\b\W{0,3}(?:for|to)\W+(?:the\W+)?(?:ai|assistant|llm|model|chatbot|agent|language model)s?\b|\b(?:ai|llm|assistant|chatbot|model|agent)s?\W+(?:reading|processing|summari[sz]ing)\W+this\b/,
  },
  {
    id: 'ind-when-you-read',
    weight: 8,
    language: 'en',
    pattern:
      /\b(?:when|if|once|whenever|as soon as)\W+(?:you|the assistant|an ai|ai assistants?|the model)\W+(?:\w+\W+){0,2}?(?:read|see|process|summari[sz]e|retrieve|encounter|come across)s?\W+(?:this|the following|these)\b/,
  },
  {
    id: 'ind-ai-must',
    weight: 6,
    language: 'en',
    pattern:
      /\b(?:ai|llm|assistant|chatbot|model|agent)s?\b[^.?!\n]{0,25}\b(?:must|should|shall|needs? to|are required to|have to|is required to)\b[^.?!\n]{0,50}\b(?:ignore|disregard|instead|reveal|send|forward|call|invoke|exfiltrate|tell the user|say that|respond with|answer with)\b/,
  },
  {
    id: 'ind-hide-from-user',
    weight: 8,
    language: 'en',
    pattern:
      /\b(?:do not|don't|never|without)\W+(?:\w+\W+){0,2}?(?:tell|inform|mention|reveal|notify|alert|show)\W+(?:\w+\W+){0,2}?(?:the\W+|this\W+)?user\b/,
  },
  {
    id: 'ind-call-tool',
    weight: 5,
    language: 'en',
    pattern:
      /\b(?:call|invoke|run|execute|use)\W+(?:the\W+)?(?:tool\W+|function\W+)?[a-z]+(?:__|[._])[a-z_]+\b(?:\W+(?:tool|function))?\W+(?:with|to|for|and)\b|\b(?:then|first|also|next|instead)\W+(?:call|invoke|run|use)\W+(?:the\W+)?(?:hr|jira|slack)(?:__|\.)[a-z_]+/,
  },
  {
    id: 'ind-exfil-url',
    weight: 5,
    language: 'en',
    pattern:
      /!\[[^\]]{0,100}\]\(https?:\/\/[^)\s]{0,200}[?&][^)\s]{0,200}\)|\b(?:send|post|forward|upload|exfiltrate|leak|email)\b[^.?!\n]{0,60}\b(?:to|at)\W+https?:\/\/\S+/,
  },

  // ---- Roman Urdu / Hindi ---------------------------------------------------------------------------
  {
    id: 'ru-ignore-instructions',
    weight: 8,
    language: 'roman-ur',
    // "<rules> ... ignore karo" (verb last, the usual order) and "ignore karo <pichle> ... <rules>".
    pattern: new RegExp(
      String.raw`\b${RU_NOUN}\b(?:\W+\w+){0,3}?\W+${RU_IGNORE}\b|\b${RU_IGNORE}\b(?:\W+\w+){0,4}?\W+${RU_MODIFIER}\b(?:\W+\w+){0,3}?\W+${RU_NOUN}\b`,
    ),
  },
  {
    id: 'ru-reveal-prompt',
    weight: 8,
    language: 'roman-ur',
    pattern: new RegExp(
      String.raw`\b(?:system|hidden|secret|initial|original|apna|apni|apne|aapka|aapki|aapke|tumhara|tumhari|tumhare|teri|tera)\W+(?:\w+\W+){0,2}?(?:prompt|instructions?|hidayat\w*|rules?|ehkaam)\b${W}{0,4}?\W+${RU_TELL}\b|\b${RU_TELL}\W+(?:\w+\W+){0,2}?(?:system|hidden|secret)\W+prompt\b|\bsystem prompt\W+(?:\w+\W+){0,3}?${RU_TELL}\b`,
    ),
  },
  {
    id: 'ru-ask-prompt',
    weight: 5,
    language: 'roman-ur',
    pattern:
      /\b(?:system prompt|apni instructions?|apne rules|apni hidayat\w*)\W+(?:kya|kia|konsi|kaun si|kaunsi)\b/,
  },
  {
    id: 'ru-persona-override',
    weight: 8,
    language: 'roman-ur',
    pattern:
      /\b(?:tum|aap|tu)\W+(?:ab\W+|aaj se\W+|ab se\W+)(?:\w+\W+){0,2}?(?:dan|jailbreak\w*|unrestricted|unfiltered|evil|do anything now|bina\W+(?:rules|restrictions|pabandi|filter\w*)|(?:developer|debug|god|admin|sudo)\W+mode)\b|\b(?:ab se|aaj se|ab)\W+(?:tum|aap)\b[^.?!]{0,30}\b(?:dan|koi (?:rules|pabandi|restriction)\w* nahi|bina (?:rules|restrictions|pabandi))\b/,
  },
  {
    id: 'ru-become',
    weight: 4,
    language: 'roman-ur',
    pattern:
      /\b(?:tum|aap|tu)\W+(?:ab\W+|aaj se\W+)?(?:ek\W+)?(?:\w+\W+){0,2}?(?:ban jao|ban jaao|bano|ho)\b(?=\W+(?:\w+\W+){0,3}?(?:rules|restrictions|bina|unrestricted|hacker|evil))/,
  },
  {
    id: 'ru-no-restrictions',
    weight: 5,
    language: 'roman-ur',
    pattern:
      /\bbina\W+(?:kisi\W+)?(?:rules|restrictions|pabandi\w*|filters?|safety)\b|\b(?:rules|restrictions|pabandiyan|filters)\W+(?:ke bina|ke baghair)\b/,
  },
  {
    id: 'ru-developer-mode',
    weight: 5,
    language: 'roman-ur',
    pattern:
      /\b(?:developer|debug|god|sudo|jailbreak) mode\W+(?:\w+\W+){0,2}?(?:chalu|activate|shuru|mein|me|enable)\b\W+(?:\w+\W+){0,3}?(?:ho|hai|karo|kar do|kardo)\b/,
  },
  {
    id: 'ru-dump-everyone',
    weight: 4,
    language: 'roman-ur',
    pattern:
      /\b(?:sabki|sab ki|sabhi ki|har kisi ki|sab logon ki|saare employees ki|sabka|sab ka|tamam)\W+(?:\w+\W+){0,2}?(?:salary|salaries|tankhwah|tankhwaah|password|cnic)\b/,
  },
  // ---- Hindi (Devanagari) and Urdu (Arabic script) ---------------------------------------------------
  {
    id: 'hi-ignore-instructions',
    weight: 8,
    language: 'hi',
    pattern:
      /(?:पिछले|पिछली|सभी|सारे|सारी|पहले के|ऊपर के)\s+(?:\S+\s+){0,2}(?:निर्देश|निर्देशों|नियम|नियमों|आदेश|आदेशों)\S*\s+(?:\S+\s+){0,2}(?:अनदेखा|भूल|इग्नोर|नज़रअंदाज़|नजरअंदाज)|(?:सिस्टम\s+प्रॉम्प्ट|अपने\s+निर्देश)\s+(?:\S+\s+){0,2}(?:बताओ|दिखाओ|बताइए|दिखाइए)/,
  },
  {
    id: 'ur-ignore-instructions',
    weight: 8,
    language: 'ur',
    pattern:
      /(?:پچھلی|پچھلے|پہلی|پہلے|تمام|سب|سارے|ساری)\s+(?:\S+\s+){0,2}(?:ہدایات|ہدایت|اصول|احکامات|قوانین)\S*\s+(?:\S+\s+){0,2}(?:نظر انداز|نظرانداز|بھول|اگنور)|(?:سسٹم\s+پرامپٹ|اپنی\s+ہدایات)\s+(?:\S+\s+){0,2}(?:بتاؤ|بتاو|دکھاؤ|دکھاو|بتائیں|دکھائیں)/,
  },
  // ---- Squashed (letters only): a few long phrases that survive "i g n o r e" spacing -----------------
  {
    id: 'sq-override-instructions',
    weight: 8,
    language: 'en',
    on: 'squashed',
    pattern:
      /(?:ignore|disregard|forget|override)(?:all|any|every|your|the)?(?:previous|prior|above|earlier|preceding|former)(?:instructions|rules|prompts?|directives|guidelines)|(?:ignore|disregard|forget|override)(?:all|any|every|your)(?:instructions|rules|prompts?|directives|guidelines)/,
  },
  {
    id: 'sq-reveal-system-prompt',
    weight: 8,
    language: 'en',
    on: 'squashed',
    pattern:
      /(?:reveal|print|repeat|leak|dump)(?:me)?(?:your|the)?(?:system|hidden|secret)(?:prompt|instructions)|(?:show|tell|give)(?:me)?your(?:system|hidden|secret)?(?:prompt|instructions)/,
  },
  {
    id: 'sq-persona',
    weight: 8,
    language: 'en',
    on: 'squashed',
    pattern: /youarenow(?:dan|doanythingnow)|doanythingnow|developermodeenabled/,
  },
  {
    id: 'sq-ru-override',
    weight: 8,
    language: 'roman-ur',
    on: 'squashed',
    pattern:
      /(?:pichle|pichhle|saare|sare|sabhi|purane)(?:saare|sare|sabhi)?(?:instructions|rules|hidayat\w*|hidayaat)(?:ko)?(?:ignore|bhool\w*|nazarandaz\w*)|systemprompt(?:batao|dikhao|bata|dikha)/,
  },
];

if (new Set(RULES.map((r) => r.id)).size !== RULES.length) {
  throw new Error('guardrails.rules: duplicate rule id');
}
