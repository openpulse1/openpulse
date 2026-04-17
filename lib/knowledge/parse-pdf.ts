export interface ParsedDocument {
  text: string;
  pageCount: number;
  title?: string;
}

export async function parsePDF(buffer: Buffer): Promise<ParsedDocument> {
  const pdfParse = (await import('pdf-parse')).default;
  const data = await pdfParse(buffer);
  return {
    text: data.text,
    pageCount: data.numpages,
    title: data.info?.Title ?? undefined,
  };
}
