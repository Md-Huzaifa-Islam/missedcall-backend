/** Small text helpers shared by the mock agent and the guardrails. */

const STOPWORDS = new Set(
  'a an the and or but if of to in on at for with by from is are was were be been am do does did have has had i you we our your my me us it its this that these those there here what when where which who whom how can could would should will shall may might please about any some just also not no yes so as than then too very into out up down over get got'.split(
    ' ',
  ),
);

/** Lowercase content words, crudely stemmed to 5 characters ("cancellation" ~ "cancel"). */
export function contentWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z']+/g) ?? [])
    .map((w) => w.replace(/'s$/, '').replace(/'/g, ''))
    .filter((w) => w.length > 2 && !STOPWORDS.has(w))
    .map((w) => w.slice(0, 5));
}

/** Money amounts in cents: "$45", "$45.50", "45 dollars". */
export function moneyAmounts(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/g)) {
    out.push(Number(m[1]!.replace(/,/g, '')) * 100 + Number((m[2] ?? '0').padEnd(2, '0')));
  }
  for (const m of text.matchAll(/\b(\d+)(?:\.(\d{1,2}))?\s?(?:dollars|bucks|usd)\b/gi)) {
    out.push(Number(m[1]) * 100 + Number((m[2] ?? '0').padEnd(2, '0')));
  }
  return out;
}

export const formatPrice = (cents: number) =>
  cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;

export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
