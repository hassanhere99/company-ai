/**
 * Does this message probably need a tool? Two cheap signals, in English, Roman Urdu and Urdu script:
 * a verb that asks to DO something (write tools), and first person words that ask about the
 * speaker's own data ("my leave balance": read tools). Words are matched as whole words, on a
 * lower-cased NFKC copy. A false positive only costs the big model; a false negative costs the
 * user a refusal, so the lists lean towards matching.
 */

const WRITE_VERBS = [
  // English
  'apply',
  'applying',
  'book',
  'raise',
  'create',
  'submit',
  'post',
  'send',
  'cancel',
  'schedule',
  'notify',
  'ticket',
  // Roman Urdu / Hindi
  'lagao',
  'laga',
  'lagana',
  'bhejo',
  'bhej',
  'bhijwao',
  'banao',
  'bana',
  'karo',
  'kardo',
  'chahiye',
  'chahie',
  'dalo',
  'daal',
];

/** Things the tools hold records of (pay, balances). Asking about them is asking for a lookup, not a policy. */
const RECORD_WORDS = [
  'salary',
  'salaries',
  'pay',
  'payslip',
  'balance',
  'balances',
  'tankhwah',
  'tankhah',
  'tankhwa',
];
const URDU_RECORDS = ['تنخواہ', 'تنخواه', 'بیلنس'];

const PERSONAL_WORDS = [
  // English
  'i',
  'im',
  'ive',
  'me',
  'my',
  'mine',
  'myself',
  // Roman Urdu / Hindi
  'main',
  'mujhe',
  'mujh',
  'mera',
  'meri',
  'mere',
  'meray',
  'hamara',
  'humara',
];

/**
 * Urdu script has no case and no \b, so these are matched as the start of a word. "میں" is left out
 * on purpose: it means both "I" and "in" ("پالیسی میں"), and "in" is far more common.
 */
const URDU_WRITE = [
  'لگا',
  'لگاؤ',
  'لگائیں',
  'بھیج',
  'بنا',
  'بناؤ',
  'بنائیں',
  'کر دو',
  'کر دیں',
  'چاہیے',
  'اپلائی',
  'کریں',
];
const URDU_PERSONAL = ['میرا', 'میری', 'میرے', 'مجھے', 'ہمارا', 'ہماری'];

function words(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .replace(/['’`]/g, '')
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

const WRITE = new Set(WRITE_VERBS);
const RECORDS = new Set(RECORD_WORDS);
const PERSONAL = new Set(PERSONAL_WORDS);

function hasUrdu(text: string, list: string[]): boolean {
  const spaced = ` ${text
    .normalize('NFKC')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')} `;
  return list.some((w) => spaced.includes(` ${w} `) || spaced.includes(` ${w}`));
}

/** The user asks to do something that changes data: apply, raise, post, "laga do", "بھیج دو". */
export function wantsAction(message: string): boolean {
  return words(message).some((w) => WRITE.has(w)) || hasUrdu(message, URDU_WRITE);
}

/** The user speaks about themselves, so the answer may sit in their own records, not in documents. */
export function speaksAboutSelf(message: string): boolean {
  return words(message).some((w) => PERSONAL.has(w)) || hasUrdu(message, URDU_PERSONAL);
}

/** The user asks for data the tools hold (a salary, a balance), whoever it is about: "CEO ki salary kitni hai". */
export function asksForRecords(message: string): boolean {
  return words(message).some((w) => RECORDS.has(w)) || hasUrdu(message, URDU_RECORDS);
}
