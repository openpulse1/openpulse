import { createHash } from 'node:crypto';

export type DeliveredDocumentChunk = {
  document_name: string;
  chunk_id?: string;
  chunk_index?: number;
  text: string;
};

export type DocumentDelivery = {
  chunks: DeliveredDocumentChunk[];
  maxWords: number;
  hasPmg: boolean;
};

export type ContractPaymentQuote = {
  answer: string;
  amount: string;
  source: string;
  chunk_id: string;
  delivered_sha256: string;
  start: number;
  end: number;
  offset_basis: 'UTF-16 code units in delivered text';
  quote: string;
  words: number;
  provider_called: false;
};

const framing = new Set(('how much what amount in of on for to at by a an the and does did do report reports commission '
  + 'according attribute attributes attributed from payment payments contract contracts s').split(' '));
const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
const terms = (text: string) => text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** A reported payment tied to named contracts can be quoted without generating
 * a new relationship between its payment amount and nearby contract values.
 * This conservative path requires every distinguishing query term in one
 * complete delivered sentence. It does no arithmetic or status inference. */
export function contractPaymentQuote(query: string, delivery: DocumentDelivery | null | undefined): ContractPaymentQuote | null {
  if (!delivery || delivery.hasPmg || !Number.isFinite(delivery.maxWords) || delivery.maxWords < 1
    || !/\b(?:how much|what amount)\b/i.test(query) || !/\bpayments?\b/i.test(query)
    || !/\bcontracts\b/i.test(query)
    || /\b(?:compare|compared|versus|difference|why|explain|sum|combined|each|only|just)\b/i.test(query)) return null;
  const sources = new Set(delivery.chunks.map(c => c.document_name));
  if (sources.size !== 1) return null;
  const recipientStart = query.toLowerCase().indexOf('payments to ');
  const recipientEnd = query.toLowerCase().indexOf(' does ', recipientStart + 'payments to '.length);
  if (recipientStart < 0 || recipientEnd < 0) return null;
  const recipient = terms(query.slice(recipientStart + 'payments to '.length, recipientEnd));
  if (!recipient.length || recipient.length > 8) return null;
  // A named report is source identity. It is not a recipient or contract.
  let question = query;
  const commissionStart = question.toLowerCase().indexOf('does ');
  const commissionEnd = question.toLowerCase().indexOf(' commission', commissionStart + 5);
  if (commissionStart >= 0 && commissionEnd > commissionStart
    && /^[\p{L}'’ ]+$/u.test(question.slice(commissionStart + 5, commissionEnd))) {
    question = question.slice(0, commissionStart) + question.slice(commissionEnd + ' commission'.length);
  }
  const attribution = question.toLowerCase().lastIndexOf('according to ');
  if (attribution >= 0) question = question.slice(0, attribution);
  const required = [...new Set(terms(question).filter(t => !framing.has(t)))];
  if (required.length < 3) return null;
  const candidates: ContractPaymentQuote[] = [];
  const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
  for (const chunk of delivery.chunks.slice(0, 2)) {
    if (!chunk.chunk_id || !chunk.document_name || chunk.document_name.length > 200) continue;
    for (const sentence of segmenter.segment(chunk.text)) {
      const quote = sentence.segment.trim();
      if (!/[.!?][\s”"')]*$/.test(quote) || quote.includes('[…]') || /^[a-z]/.test(quote)
        || /\b(?:no|not|never|unpaid|proposed|invoice|hypothetical)\b/i.test(quote)
        || /\[(?:REMEMBER|MEMORY|CLIENT|FORGET):|\*\*|^\s*#/i.test(quote)) continue;
      const present = new Set(terms(quote));
      if (!required.every(t => present.has(t))) continue;
      const amounts = [...quote.matchAll(/\b(?:R|USD|ZAR)\s*\d(?:\d|[,.](?=\d)|\s(?=\d{3}\b))*/gi)]
        .filter(m => /\bpayments?\b(?:[^.!?;]|\.(?=\d))*$/i.test(quote.slice(0, m.index)));
      if (amounts.length !== 1) continue;
      const beforeAmount = quote.slice(Math.max(0, amounts[0].index! - 90), amounts[0].index!);
      const paymentAt = beforeAmount.toLowerCase().lastIndexOf('payments to ');
      const paymentTerms = terms(beforeAmount.slice(paymentAt + 'payments to '.length));
      if (paymentAt < 0 || !recipient.every((term, index) => paymentTerms[index] === term)
        || paymentTerms.slice(recipient.length).join(' ') !== 'account for') continue;
      const unit = quote.slice(amounts[0].index! + amounts[0][0].length).match(/^\s+(?:million|billion|thousand)\b/i)?.[0] ?? '';
      const amount = amounts[0][0] + unit;
      const answer = `${amount}.\n\nThe source states: “${quote}”\n\nSource: ${chunk.document_name}.`;
      const count = words(answer);
      if (count > delivery.maxWords) continue;
      const start = sentence.index + sentence.segment.indexOf(quote);
      candidates.push({ answer, amount, source: chunk.document_name, chunk_id: chunk.chunk_id,
        delivered_sha256: createHash('sha256').update(chunk.text).digest('hex'),
        start, end: start + quote.length, offset_basis: 'UTF-16 code units in delivered text',
        quote, words: count, provider_called: false });
    }
  }
  if (!candidates.length || new Set(candidates.map(c => c.amount)).size !== 1) return null;
  // Different clauses may carry different conditions even at the same amount.
  if (new Set(candidates.map(c => c.quote.replace(/\s+/g, ' '))).size !== 1) return null;
  return candidates[0];
}
