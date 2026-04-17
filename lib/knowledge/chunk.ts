export interface TextChunk {
  text: string;
  chunkIndex: number;
  totalChunks: number;
  wordCount: number;
}

export function chunkText(
  text: string,
  targetWords = 400,
  overlapWords = 50
): TextChunk[] {
  const cleaned = text
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+/g, ' ')
    .trim();

  const words = cleaned.split(/\s+/);
  const chunks: TextChunk[] = [];
  let i = 0;

  while (i < words.length) {
    const end = Math.min(i + targetWords, words.length);
    const chunkWords = words.slice(Math.max(0, i - overlapWords), end);
    const chunkBody = chunkWords.join(' ');

    if (chunkBody.length > 50) {
      chunks.push({
        text: chunkBody,
        chunkIndex: chunks.length,
        totalChunks: 0,
        wordCount: chunkWords.length,
      });
    }

    i += targetWords - overlapWords;
  }

  return chunks.map((c) => ({ ...c, totalChunks: chunks.length }));
}
