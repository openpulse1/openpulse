import { createRequire } from 'node:module';

export interface ParsedDocument {
  text: string;
  pageCount: number;
  title?: string;
}

type PdfParseResult = {
  text?: string;
  numpages?: number;
  info?: {
    Title?: unknown;
  } | null;
};

type PdfParseFunction = (buffer: Buffer) => Promise<PdfParseResult>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function parsePDF(buffer: Buffer): Promise<ParsedDocument> {
  try {
    const require = createRequire(import.meta.url);
    const pdfParse = require('pdf-parse/lib/pdf-parse.js') as PdfParseFunction;
    const data = await pdfParse(buffer);
    const title = typeof data.info?.Title === 'string' ? data.info.Title : undefined;

    return {
      text: data.text ?? '',
      pageCount: data.numpages ?? 0,
      title,
    };
  } catch (err) {
    console.error('[knowledge/parse-pdf] PDF extraction failed:', errorMessage(err));
    throw new Error('PDF_TEXT_EXTRACTION_FAILED');
  }
}
