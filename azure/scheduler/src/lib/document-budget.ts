import { BlobServiceClient } from '@azure/storage-blob';

/** USD microdollars. The ceiling cannot be raised through an app setting. */
export const DOCUMENT_MONTHLY_LIMIT = 100_000_000;
export type ExtractionModel = 'prebuilt-read' | 'prebuilt-layout';
const PAGE_COST = { 'prebuilt-read': 1_500, 'prebuilt-layout': 10_000 } as const;
export interface DocumentBudget {
  version: 1;
  month: string;
  baselineMicros: number;
  reservations: Record<string, number>;
}
export interface BudgetStore {
  read(month: string): Promise<{ ledger: unknown; etag: string }>;
  replace(month: string, ledger: DocumentBudget, etag: string): Promise<boolean>;
}

export function budgetMonth(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

function amount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= DOCUMENT_MONTHLY_LIMIT;
}

export function validateBudget(value: unknown, month: string): DocumentBudget {
  if (!value || typeof value !== 'object') throw new Error('DOCUMENT_BUDGET_INVALID');
  const ledger = value as DocumentBudget;
  if (ledger.version !== 1 || ledger.month !== month || !amount(ledger.baselineMicros)
    || !ledger.reservations || typeof ledger.reservations !== 'object' || Array.isArray(ledger.reservations)) {
    throw new Error('DOCUMENT_BUDGET_INVALID');
  }
  for (const [key, cost] of Object.entries(ledger.reservations)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !amount(cost) || cost === 0) throw new Error('DOCUMENT_BUDGET_INVALID');
  }
  return ledger;
}

function needsReservation(ledger: DocumentBudget, id: string, cost: number): boolean {
  const prior = ledger.reservations[id];
  if (prior !== undefined && prior !== cost) throw new Error('DOCUMENT_BUDGET_RESERVATION_CONFLICT');
  const total = ledger.baselineMicros + Object.values(ledger.reservations).reduce((sum, entry) => sum + entry, 0);
  if (total + (prior === undefined ? cost : 0) > DOCUMENT_MONTHLY_LIMIT) throw new Error('DOCUMENT_MONTHLY_BUDGET_EXHAUSTED');
  return prior === undefined;
}

/** Reserve before submission; uncertain/failed submissions retain their charge. */
export async function reserveDocumentBudget(store: BudgetStore, id: string, model: ExtractionModel, pages: number,
  now: () => Date = () => new Date()): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(id) || !Object.hasOwn(PAGE_COST, model)
    || !Number.isSafeInteger(pages) || pages < 1 || pages > 2000) throw new Error('DOCUMENT_BUDGET_INPUT_INVALID');
  const month = budgetMonth(now());
  const cost = PAGE_COST[model] * pages;
  for (let attempt = 0; attempt < 12; attempt++) {
    const current = await store.read(month);
    const ledger = validateBudget(current.ledger, month);
    const needed = needsReservation(ledger, id, cost);
    if (budgetMonth(now()) !== month) throw new Error('DOCUMENT_BUDGET_MONTH_CHANGED');
    if (!needed) return month;
    const next = { ...ledger, reservations: { ...ledger.reservations, [id]: cost } };
    if (await store.replace(month, next, current.etag)) {
      if (budgetMonth(now()) !== month) throw new Error('DOCUMENT_BUDGET_MONTH_CHANGED');
      return month;
    }
  }
  throw new Error('DOCUMENT_BUDGET_BUSY');
}

/** Missing monthly ledgers fail closed until billing and outstanding jobs are reconciled. */
export function blobBudgetStore(blobs: BlobServiceClient, signal: AbortSignal): BudgetStore {
  const container = blobs.getContainerClient('document-work');
  return {
    async read(month) {
      const response = await container.getBlockBlobClient(`budget/${month}.json`).download(0, undefined, { abortSignal: signal });
      if (!response.etag || !response.readableStreamBody) throw new Error('DOCUMENT_BUDGET_UNAVAILABLE');
      const parts: Buffer[] = [];
      for await (const part of response.readableStreamBody) parts.push(Buffer.from(part));
      return { ledger: JSON.parse(Buffer.concat(parts).toString()) as unknown, etag: response.etag };
    },
    async replace(month, ledger, etag) {
      try {
        await container.getBlockBlobClient(`budget/${month}.json`).uploadData(Buffer.from(JSON.stringify(ledger)),
          { conditions: { ifMatch: etag }, abortSignal: signal });
        return true;
      } catch (error) {
        if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 412) return false;
        throw error;
      }
    },
  };
}
