import { describe, expect, it } from 'vitest';
import { isSmalltalk, looksLikeNoAnswer } from './index.js';
import { asksForRecords, speaksAboutSelf, wantsAction } from './router.intent.js';

describe('isSmalltalk', () => {
  it.each([
    'hi',
    'Hi!',
    'HELLO',
    'hello there',
    'hiii',
    'good morning',
    'Good morning, how are you?',
    'thanks',
    'thank you!',
    'ok',
    'bye',
    'who are you?',
    'salam',
    'Assalamualaikum',
    'assalam o alaikum bhai',
    'kya haal hai',
    'shukriya',
    'allah hafiz',
    'tum kaun ho?',
    'سلام',
    'السلام علیکم',
    'شکریہ',
    'آپ کون ہیں؟',
  ])('%s is small talk', (message) => {
    expect(isSmalltalk(message)).toBe(true);
  });

  it.each([
    '',
    '?',
    'hi, how many sick leaves do I get',
    'hello can you apply leave for me',
    'thanks, now raise a ticket',
    'salam, meri leave kitni hai',
    'what is the leave policy',
    'ok so what happens if I am late',
    `hi ${'x'.repeat(80)}`,
    'سلام، میری چھٹیاں کتنی ہیں',
  ])('%j is not small talk', (message) => {
    expect(isSmalltalk(message)).toBe(false);
  });
});

describe('wantsAction and speaksAboutSelf', () => {
  it.each([
    'apply leave tomorrow',
    'Please raise a ticket',
    'post this in #general',
    'book a meeting room',
    'chutti laga do',
    'ticket banao',
    'leave chahiye',
    'پیغام بھیج دو',
  ])('%s asks to do something', (m) => {
    expect(wantsAction(m)).toBe(true);
  });

  it.each([
    'what is the leave policy',
    'who approves expenses',
    'kitni chuttiyan milti hain',
    'چھٹی کی پالیسی',
  ])('%s does not', (m) => {
    expect(wantsAction(m)).toBe(false);
  });

  it.each([
    'how many days do I have',
    "I'm sick",
    'show me my tickets',
    'mujhe batao',
    'meri leave',
    'میری تنخواہ',
  ])('%s speaks about the speaker', (m) => {
    expect(speaksAboutSelf(m)).toBe(true);
  });

  it.each([
    'what is the leave policy',
    'who approves expenses',
    'پالیسی میں کیا ہے',
    'office timings',
  ])('%s does not', (m) => {
    expect(speaksAboutSelf(m)).toBe(false);
  });
});

describe('asksForRecords', () => {
  it.each([
    'CEO ki salary kitni hai?',
    'what is the balance',
    'Imran ki tankhwah',
    'مینیجر کی تنخواہ',
  ])('%s asks for data the tools hold', (m) => {
    expect(asksForRecords(m)).toBe(true);
  });
  it.each([
    'what is the leave policy',
    'who approves expenses',
    'office timings',
    'پالیسی میں کیا ہے',
  ])('%s does not', (m) => {
    expect(asksForRecords(m)).toBe(false);
  });
});

describe('looksLikeNoAnswer', () => {
  it.each([
    "I don't know the answer to that.",
    'I do not have that information. Please ask HR.',
    "Sorry, I couldn't find anything about that in the documents.",
    "I can't help with that.",
    "I'm not sure about this one.",
    'I am not able to answer that.',
    'There is no relevant information in the documents.',
    'Mujhe iska pakka jawab nahi pata, HR se poochiye.',
    'Mujhe nahi pata.',
    'Maaf kijiye, main madad nahi kar sakta.',
    'مجھے اس کا جواب معلوم نہیں۔',
    'معذرت، میں مدد نہیں کر سکتا۔',
  ])('%s is a refusal', (answer) => {
    expect(looksLikeNoAnswer(answer)).toBe(true);
  });

  it.each([
    'You get 10 sick leaves a year [1].',
    'Hello! How can I help you today?',
    'Annual leave is 20 days. Mujhe khushi hai ke aap ne poocha.',
    `${'The policy is long and detailed. '.repeat(20)}I don't know about contractors.`,
    '',
  ])('%s is not', (answer) => {
    expect(looksLikeNoAnswer(answer)).toBe(false);
  });
});
