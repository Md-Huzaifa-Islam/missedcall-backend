import type { AgentContext } from './llm/types.js';
import { contentWords, formatPrice, moneyAmounts, sentences } from './text.js';

/**
 * Output guardrails. The prompt asks the model to use only business data; these checks make
 * sure an SMS that breaks that rule is never sent, whatever the model.
 */

export const MAX_AGENT_TURNS = 12;
export const MAX_SMS_CHARS = 640;

const POLICY =
  /\b(refunds?|deposits?|fees?|charged?|penalt\w*|insurance|warrant\w*|guarantee\w*|discounts?|parking|polic(y|ies)|late|no[- ]shows?|free of charge|complimentary)\b/i;

export interface GuardViolation {
  rule: 'PRICE_NOT_IN_DATA' | 'POLICY_NOT_IN_DATA';
  detail: string;
}

/** Money amounts allowed in a reply: service prices plus amounts written in the FAQ/about text. */
function allowedAmounts(ctx: AgentContext): Set<number> {
  const allowed = new Set(ctx.services.map((s) => s.priceCents));
  for (const text of [ctx.business.about, ...ctx.faqs.map((f) => f.answer)]) {
    for (const cents of moneyAmounts(text)) allowed.add(cents);
  }
  return allowed;
}

/** Words the business itself has written, for grounding policy statements. */
function groundingVocabulary(ctx: AgentContext): Set<string> {
  return new Set(
    contentWords(
      [
        ctx.business.about,
        ctx.business.address,
        ...ctx.faqs.flatMap((f) => [f.question, f.answer]),
      ].join(' '),
    ),
  );
}

export function checkReply(text: string, ctx: AgentContext, toolText = ''): GuardViolation[] {
  const violations: GuardViolation[] = [];
  const allowed = allowedAmounts(ctx);
  for (const cents of moneyAmounts(text)) {
    if (!allowed.has(cents))
      violations.push({ rule: 'PRICE_NOT_IN_DATA', detail: formatPrice(cents) });
  }
  const vocab = groundingVocabulary(ctx);
  const fromTools = new Set(contentWords(toolText));
  for (const sentence of sentences(text)) {
    if (!POLICY.test(sentence)) continue;
    const words = contentWords(sentence).filter((w) => !fromTools.has(w));
    if (!words.length) continue;
    const grounded = words.filter((w) => vocab.has(w)).length / words.length;
    if (grounded < 0.6)
      violations.push({ rule: 'POLICY_NOT_IN_DATA', detail: sentence.slice(0, 160) });
  }
  return violations;
}

export const safeFallback = (businessName: string) =>
  `I'm not able to confirm that from our information. Would you like someone from ${businessName} to call you back?`;

/**
 * Spoken replies: no markdown, URLs or bullets, which a voice would read out literally. Numbered
 * choices become "Option 1: …" so the caller can answer with the number.
 */
export function tidySpoken(text: string): string {
  return tidy(text)
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/(^|\s)(\d)\)\s+/gm, '$1Option $2: ')
    .split(/\s*\n+\s*/)
    .filter(Boolean)
    .map((line, i, all) => (i < all.length - 1 && !/[.?!:,]$/.test(line) ? `${line}.` : line))
    .join(' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** SMS-sized, no markdown. */
export function tidy(text: string): string {
  const plain = text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/^#+\s*/gm, '')
    .trim();
  return plain.length > MAX_SMS_CHARS ? `${plain.slice(0, MAX_SMS_CHARS - 1).trimEnd()}…` : plain;
}
