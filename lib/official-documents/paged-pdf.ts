import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { MAX_DOCUMENT_CHARACTERS, MAX_DOCUMENT_PAGES, MAX_REMOTE_DOCUMENT_BYTES } from '@/lib/knowledge/limits';

export interface PhysicalPage { physical_page: number; text: string }
export interface PageExtraction { pages: PhysicalPage[]; page_count: number; parser_version: string; status: 'ready_for_review' | 'ocr_required' }

const workerCode = `
const { parentPort, workerData } = require('node:worker_threads');
const { pathToFileURL } = require('node:url');
(async () => {
  const pdf = await import(pathToFileURL(workerData.parser).href);
  const doc = await pdf.getDocument({ data: new Uint8Array(workerData.bytes), isEvalSupported: false,
    useSystemFonts: false, verbosity: 0 }).promise;
  try {
    if (!doc.numPages || doc.numPages > workerData.maxPages) throw new Error('PDF_PAGE_LIMIT');
    const pages = []; let characters = 0;
    for (let i = 1; i <= doc.numPages; i++) {
      const content = await (await doc.getPage(i)).getTextContent();
      let text = '';
      for (const item of content.items) {
        if (typeof item.str === 'string') text += item.str + (item.hasEOL ? '\\n' : ' ');
      }
      characters += text.length;
      if (characters > workerData.maxCharacters) throw new Error('PDF_TEXT_LIMIT');
      pages.push({ physical_page: i, text });
    }
    parentPort.postMessage({ pages, page_count: doc.numPages, parser_version: 'pdfjs-' + pdf.version + '-physical-pages-v1',
      status: pages.some(p => p.text.trim().length < 20) ? 'ocr_required' : 'ready_for_review' });
  } finally { await doc.destroy(); }
})().catch(() => parentPort.postMessage({ error: 'PDF_EXTRACTION_FAILED' }));
`;

/** CPU work runs in a terminable thread; a timer on the request thread alone cannot bound it. */
export async function extractPhysicalPages(bytes: Buffer, deadline: number): Promise<PageExtraction> {
  if (bytes.length > MAX_REMOTE_DOCUMENT_BYTES || bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('OFFICIAL_PDF_INVALID');
  const remaining = Math.min(15_000, deadline - Date.now());
  if (remaining <= 0) throw new Error('OFFICIAL_DEADLINE');
  const packagePath = createRequire(import.meta.url).resolve('pdfjs-dist/package.json');
  const parser = join(dirname(packagePath), 'legacy/build/pdf.mjs');
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerCode, { eval: true,
      resourceLimits: { maxOldGenerationSizeMb: 192 },
      workerData: { bytes, parser, maxPages: MAX_DOCUMENT_PAGES, maxCharacters: MAX_DOCUMENT_CHARACTERS },
    });
    let settled = false;
    const finish = (value?: PageExtraction, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); worker.terminate().catch(() => { /* Thread is already terminating. */ });
      if (error) reject(error); else resolve(value!);
    };
    const timer = setTimeout(() => finish(undefined, new Error('PDF_EXTRACTION_TIMEOUT')), remaining);
    worker.once('message', (value: PageExtraction | { error: string }) => {
      if ('error' in value) finish(undefined, new Error('PDF_EXTRACTION_FAILED')); else finish(value);
    });
    worker.once('error', () => finish(undefined, new Error('PDF_EXTRACTION_FAILED')));
    worker.once('exit', code => { if (code !== 0) finish(undefined, new Error('PDF_EXTRACTION_FAILED')); });
  });
}
