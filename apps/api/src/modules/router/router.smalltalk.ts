/**
 * Greetings and small talk in English, Roman Urdu and Urdu script. The whole message has to be
 * small talk ("hi", "salam, kya haal hai?", "شکریہ"): a greeting followed by a real question is not.
 */

const PHRASES = [
  // English
  'hi',
  'hello',
  'hey',
  'hi there',
  'good morning',
  'good afternoon',
  'good evening',
  'good night',
  'morning',
  'how are you',
  'how are you doing',
  'how is it going',
  'whats up',
  'sup',
  'thanks',
  'thank you',
  'thank you so much',
  'thx',
  'ok',
  'okay',
  'cool',
  'great',
  'got it',
  'bye',
  'goodbye',
  'see you',
  'who are you',
  'what are you',
  // Roman Urdu / Hindi
  'salam',
  'salaam',
  'slam',
  'assalam o alaikum',
  'assalamualaikum',
  'assalam o alaykum',
  'assalamu alaikum',
  'aoa',
  'walaikum assalam',
  'walaikum salam',
  'kya haal hai',
  'kya hal hai',
  'kya haal',
  'kaise ho',
  'kese ho',
  'kaise hain',
  'aap kaise hain',
  'theek hai',
  'thik hai',
  'acha',
  'achha',
  'shukriya',
  'shukria',
  'bohat shukriya',
  'meherbani',
  'khuda hafiz',
  'allah hafiz',
  'tum kaun ho',
  'aap kaun hain',
  'aap kaun ho',
  'namaste',
  // Urdu script
  'سلام',
  'السلام علیکم',
  'وعلیکم السلام',
  'کیا حال ہے',
  'کیسے ہیں',
  'آپ کیسے ہیں',
  'ٹھیک ہے',
  'شکریہ',
  'بہت شکریہ',
  'خدا حافظ',
  'اللہ حافظ',
  'آپ کون ہیں',
  'تم کون ہو',
];

/** Words that may follow a greeting without turning it into a question. */
const FILLER = [
  'there',
  'everyone',
  'team',
  'bhai',
  'sir',
  'ji',
  'dost',
  'yaar',
  'assistant',
  'جی',
];

/**
 * Lower case, NFKC, punctuation to spaces, one space between words, stretched letters shortened
 * ("hiiii" -> "hi"). Only for matching word lists: the cache has its own, stricter key normaliser.
 */
function fold(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/(\p{L})\1{2,}/gu, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SMALLTALK = new RegExp(
  `^(?:(?:${PHRASES.map(escape).join('|')})(?: (?:${FILLER.map(escape).join('|')}))*)(?: (?:${PHRASES.map(escape).join('|')})(?: (?:${FILLER.map(escape).join('|')}))*)?$`,
  'u',
);

/** At most this many characters: a long message is never just small talk, whatever it starts with. */
const MAX_SMALLTALK_CHARS = 60;

export function isSmalltalk(message: string): boolean {
  const folded = fold(message);
  return folded.length > 0 && folded.length <= MAX_SMALLTALK_CHARS && SMALLTALK.test(folded);
}
