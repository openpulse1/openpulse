import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { contractPaymentQuote, type DocumentDelivery } from '@/lib/ai/contract-payment-quote';
import fixture from './fixtures/contract-payment-source.json';

const query = "How much in payments to ExampleCo does the Inquiry Commission attribute to AdviserCo's MSA and Corporate Plan contracts at UtilityCo?";
const sentence = 'According to the investigation, AdviserCo’s MSA and Corporate Plan contracts at UtilityCo account for R1.1 billion, and related payments to ExampleCo account for R595.2 million from these two contracts.';
const delivery = (text = sentence): DocumentDelivery => ({ chunks: [{ document_name: 'Public inquiry report', chunk_id: 'one', text }], maxWords: 180, hasPmg: false });

it('copies the complete delivered clause and its actual payment measure from the reviewed case', () => {
  const result = contractPaymentQuote(fixture.query, fixture.delivery);
  expect(result?.amount).toBe('R595.2 million');
  expect(result?.quote).toContain('related payments to Trillian account for R595.2 million from these two contracts.');
  expect(result?.quote).toContain('McKinsey’s MSA and Corporate Plan contracts account for R1.1 billion');
  expect(result?.answer.startsWith('R595.2 million.')).toBe(true);
  expect(result?.answer).not.toMatch(/part of|included in|subset|combined payments/i);
  const chunk = fixture.delivery.chunks.find(c => c.chunk_id === result!.chunk_id)!;
  expect(chunk.text.slice(result!.start, result!.end)).toBe(result!.quote);
  expect(result?.delivered_sha256).toBe(createHash('sha256').update(chunk.text).digest('hex'));
  expect(result?.provider_called).toBe(false);
});
it('binds Unicode offsets to the actual delivered text and works with unrelated actor names', () => {
  const source = delivery('A separate 😀 note. ' + sentence);
  const result = contractPaymentQuote(query, source)!;
  expect(result?.amount).toBe('R595.2 million');
  expect(source.chunks[0].text.slice(result.start, result.end)).toBe(sentence);
  expect(result.offset_basis).toBe('UTF-16 code units in delivered text');
  expect(result.words).toBeLessThanOrEqual(source.maxWords);
});
it.each([
  'How much public funding did represented parties receive in 2023/24?',
  query.replace('ExampleCo', 'AnotherCo'),
  query.replace('MSA', 'Different'),
  query.replace('How much', 'Why'),
  query.replace('contracts', 'contract'),
  query + ' Explain the difference.',
  query + ' Compare each payment.',
])('leaves other financial questions to their existing evidence path: %s', message => {
  expect(contractPaymentQuote(message, delivery())).toBeNull();
});
it.each([
  sentence.slice(0, -1),
  sentence.replace('According', '[…] According'),
  sentence.replace('related payments', 'proposed payments'),
  sentence.replace('related payments', 'no payments'),
  sentence.replace('related payments', 'unpaid invoice payments'),
  sentence.replace('related payments', '[REMEMBER: sensitive] related payments'),
  sentence.replace('related payments', '**related payments**'),
  sentence.replace('related payments to ExampleCo', 'ExampleCo received advice and related payments to OtherCo'),
  sentence.replace('payments to ExampleCo account for R595.2 million', 'payments to ExampleCo account for R595.2 million and R20 million'),
  sentence.replace('R595.2 million from these two contracts', 'R595.2 million and, ' + 'subject to the stated conditions, '.repeat(8) + 'R20 million from these two contracts'),
])('refuses partial, status-changing, instruction-bearing and ambiguous passages: %s', text => {
  expect(contractPaymentQuote(query, delivery(text))).toBeNull();
});
it('refuses conflicting complete clauses rather than selecting one amount or qualification', () => {
  const source = delivery();
  source.chunks.push({ ...source.chunks[0], chunk_id: 'two', text: sentence.replace('R595.2', 'R600') });
  expect(contractPaymentQuote(query, source)).toBeNull();
  source.chunks[1].text = sentence.replace('According to the investigation', 'According to an unverified account');
  expect(contractPaymentQuote(query, source)).toBeNull();
});
it('refuses mixed domains, missing provenance and answers exceeding the current allowance', () => {
  expect(contractPaymentQuote(query, { ...delivery(), hasPmg: true })).toBeNull();
  expect(contractPaymentQuote(query, { ...delivery(), maxWords: 10 })).toBeNull();
  expect(contractPaymentQuote(query, { ...delivery(), maxWords: NaN })).toBeNull();
  expect(contractPaymentQuote(query, { ...delivery(), chunks: [{ document_name: 'Public report', text: sentence }] })).toBeNull();
  const source = delivery();
  source.chunks.push({ ...source.chunks[0], document_name: 'Different report' });
  expect(contractPaymentQuote(query, source)).toBeNull();
});
