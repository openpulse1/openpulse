'use client';

import { useEffect, useState } from 'react';

interface SearchResult<T> {
  url: string;
  records: T[];
  unavailable: boolean;
}

export function searchesAreEmpty(...parts: { records: readonly unknown[]; pending: boolean; unavailable: boolean }[]) {
  return parts.every(part => !part.pending && !part.unavailable && part.records.length === 0);
}

/** Cleanup cancels the debounce and prevents a late response from replacing newer results. */
export function scheduleSearch<T>(url: string, delay: number, receive: (value: SearchResult<T>) => void) {
  const controller = new AbortController();
  const timer = setTimeout(async () => {
    try {
      const response = await fetch(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
      if (!response.ok) throw new Error('SEARCH_UNAVAILABLE');
      const records: unknown = await response.json();
      if (!Array.isArray(records)) throw new Error('INVALID_SEARCH_RESPONSE');
      const unavailable = response.headers.get('X-Person-Evidence-Status') === 'unavailable'
        || response.headers.get('X-Directory-Status') === 'incomplete';
      if (!controller.signal.aborted) receive({ url, records, unavailable });
    } catch {
      if (!controller.signal.aborted) receive({ url, records: [], unavailable: true });
    }
  }, delay);
  return () => { clearTimeout(timer); controller.abort(); };
}

export function useSearchResults<T>(url: string, delay: number) {
  const [result, setResult] = useState<SearchResult<T> | null>(null);
  if (result && result.url !== url) setResult(null);
  useEffect(() => {
    if (url) return scheduleSearch<T>(url, delay, setResult);
    return undefined;
  }, [url, delay]);
  const current = url && result?.url === url ? result : null;
  return { records: current?.records ?? [], pending: Boolean(url && !current), unavailable: current?.unavailable ?? false };
}
