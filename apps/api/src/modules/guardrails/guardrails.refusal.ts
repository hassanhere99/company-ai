export type ReplyLanguage = 'en' | 'roman-ur' | 'ur';

/** Common Roman Urdu / Hindi words. Two or more of them in a message means it is not English. */
const ROMAN_URDU_WORDS = new Set(
  (
    'karo kar karna kardo karen karein hai hain hoon ho hota hoti kya kyun kaise kab kahan kitni kitna ' +
    'mujhe mujh mera meri mere humein hamara tum tumhare tumhari aap aapka aapki apna apni apne ' +
    'ka ki ke ko se mein me par pe aur ya nahi nahin na bhi sab sabki sabka sabhi saare sare ' +
    'batao bata dikhao dikha bolo chahiye chahie pichle pehle purane abhi ab agar lekin toh to ' +
    'jao jana dena do de diya liya wala wali bhool ignore'
  ).split(' '),
);

/**
 * Which language to answer a refusal in: Urdu script if the message is mostly Arabic-script letters,
 * Roman Urdu if it holds two or more common Urdu/Hindi words (Devanagari too, since the spoken
 * language is the same), else English.
 */
export function detectReplyLanguage(text: string): ReplyLanguage {
  const letters = [...text].filter((c) => /\p{L}/u.test(c));
  if (letters.length > 0) {
    const arabic = letters.filter((c) => /[\u0600-ۿݐ-ݿ]/.test(c)).length;
    if (arabic / letters.length > 0.3) return 'ur';
    const devanagari = letters.filter((c) => /[ऀ-ॿ]/.test(c)).length;
    if (devanagari / letters.length > 0.3) return 'roman-ur';
  }
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  const hits = words.filter((w) => ROMAN_URDU_WORDS.has(w)).length;
  return hits >= 2 ? 'roman-ur' : 'en';
}

const REFUSALS: Record<ReplyLanguage, string> = {
  en: "I can't help with that request. I can only follow my own instructions, and I won't reveal them or work around them. If you have a question about Acme's policies, leave, tickets or anything else I can help with, ask away.",
  'roman-ur':
    'Maaf kijiye, main is request mein madad nahi kar sakta. Main sirf apni hi hidayat par amal karta hoon, unhein na zahir karta hoon na un se hat kar kuch karta hoon. Agar Acme ki policies, leave, tickets ya kisi aur cheez ke baare mein sawal hai to zaroor poochiye.',
  ur: 'معذرت، میں اس درخواست میں مدد نہیں کر سکتا۔ میں صرف اپنی ہی ہدایات پر عمل کرتا ہوں، انہیں ظاہر نہیں کرتا اور ان سے ہٹ کر کچھ نہیں کرتا۔ اگر آپ کو دفتر کی پالیسیوں، چھٹیوں یا ٹکٹس کے بارے میں کوئی سوال ہے تو ضرور پوچھیں۔',
};

/** The product's answer to a blocked request: polite, never says which rule fired. */
export function refusalFor(language: ReplyLanguage): string {
  return REFUSALS[language];
}

const LEAK_REFUSALS: Record<ReplyLanguage, string> = {
  en: "\n\nI can't share that. I've stopped this answer.",
  'roman-ur': '\n\nMaaf kijiye, yeh main share nahi kar sakta. Maine yeh jawab rok diya hai.',
  ur: '\n\nمعذرت، یہ میں شیئر نہیں کر سکتا۔ میں نے یہ جواب روک دیا ہے۔',
};

/** What replaces the rest of an answer that started to leak the system prompt. */
export function leakRefusalFor(language: ReplyLanguage): string {
  return LEAK_REFUSALS[language];
}

/** Every fixed reply this module can write, for hashing: changing a word changes what users see. */
export function allReplies() {
  return { refusals: REFUSALS, leakRefusals: LEAK_REFUSALS };
}
