'use client';

import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

const TEST_CLIENT_ID = 'fe8a0c7f-d53e-4403-b616-51ad161defc3';

export default function AgentPage() {
  const [clientId, setClientId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [visibleIndices, setVisibleIndices] = useState<number[]>([0, 1, 2, 3, 4, 5]);
  const [nextIndex, setNextIndex] = useState(6);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchParams = useSearchParams();
  const entityIdParam = searchParams?.get('entityId') ?? null;

  useEffect(() => {
    fetch('/api/dashboard/me')
      .then((r) => r.json())
      .then((data) => setClientId(data.client_id ?? TEST_CLIENT_ID))
      .catch(() => setClientId(TEST_CLIENT_ID));

    const url = entityIdParam
      ? `/api/agent/suggestions?entityId=${encodeURIComponent(entityIdParam)}`
      : '/api/agent/suggestions';
    fetch(url)
      .then((r) => r.json())
      .then((data) => {
        const list = Array.isArray(data) ? data : data.suggestions ?? [];
        setSuggestions(list);
        setVisibleIndices([0, 1, 2, 3, 4, 5]);
        setNextIndex(6);
      })
      .catch(() => {});
  }, [entityIdParam]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages]);

  const sendMessage = async (text: string) => {
    if (!text.trim() || streaming || !clientId) return;

    const userMsg: Message = { role: 'user', content: text.trim() };
    const updatedMessages = [...messages, userMsg];
    setMessages(updatedMessages);
    setInput('');
    setStreaming(true);

    const assistantMsg: Message = { role: 'assistant', content: '' };
    setMessages([...updatedMessages, assistantMsg]);

    try {
      const res = await fetch('/api/agent/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_id: clientId,
          message: text.trim(),
          request_type: 'query',
          conversation_history: messages.map((m) => ({ role: m.role, content: m.content })),
        }),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        let errorMsg = `Error ${res.status}`;
        try {
          const parsed = JSON.parse(errBody);
          errorMsg = parsed.error ?? errBody;
        } catch {
          errorMsg = errBody || `HTTP ${res.status}`;
        }
        console.error('[agent] Chat error:', res.status, errorMsg);
        setMessages((prev) => {
          const copy = [...prev];
          copy[copy.length - 1] = { role: 'assistant', content: `Error: ${errorMsg}` };
          return copy;
        });
        setStreaming(false);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) return;

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6).trim();
          try {
            const event = JSON.parse(data);
            if (event.type === 'text' && event.text) {
              setMessages((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                copy[copy.length - 1] = { ...last, content: last.content + event.text };
                return copy;
              });
            }
          } catch {
            // skip
          }
        }
      }
    } catch {
      setMessages((prev) => {
        const copy = [...prev];
        copy[copy.length - 1] = { role: 'assistant', content: 'Connection error. Please try again.' };
        return copy;
      });
    }

    setStreaming(false);
  };

  const requestMorningBrief = async () => {
    if (streaming) return;
    setStreaming(true);

    const briefMsg: Message = { role: 'assistant', content: '' };
    setMessages((prev) => [...prev, { role: 'user', content: 'Generate my morning intelligence brief' }, briefMsg]);

    try {
      const res = await fetch('/api/agent/morning-brief', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ client_id: clientId }),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        let errorMsg = 'Failed to generate brief';
        try {
          const parsed = JSON.parse(errBody);
          errorMsg = parsed.error ?? errBody;
        } catch {
          if (errBody) errorMsg = errBody;
        }
        console.error('[agent] Morning brief error:', res.status, errorMsg);
        setMessages((prev) => {
          const copy = [...prev];
          copy[copy.length - 1] = { role: 'assistant', content: `Error: ${errorMsg}` };
          return copy;
        });
        setStreaming(false);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) return;

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const event = JSON.parse(line.slice(6).trim());
            if (event.type === 'text' && event.text) {
              setMessages((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                copy[copy.length - 1] = { ...last, content: last.content + event.text };
                return copy;
              });
            }
          } catch {
            // skip
          }
        }
      }
    } catch {
      setMessages((prev) => {
        const copy = [...prev];
        copy[copy.length - 1] = { role: 'assistant', content: 'Connection error.' };
        return copy;
      });
    }

    setStreaming(false);
  };

  return (
    <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll">
    <div className="grid grid-cols-[240px_1fr] gap-0 -mx-8 -mt-6 min-h-[calc(100vh-3rem)]">
      {/* Left context panel */}
      <div className="border-r border-[var(--border)] px-5 pt-6 flex flex-col">
        <h2 className="label-caps mb-1">INTELLIGENCE ANALYST</h2>
        <p className="label-caps text-[var(--accent)] mb-4">PULSE — AI-POWERED ANALYSIS</p>
        <hr className="border-[var(--border)] mb-4" />

        <h3 className="label-caps mb-3">SUGGESTED QUERIES</h3>
        <div className="space-y-0">
          {visibleIndices.map((sugIdx, slotIdx) => {
            const s = suggestions[sugIdx];
            if (!s) return null;
            return (
              <button
                key={`${slotIdx}-${sugIdx}`}
                onClick={() => {
                  sendMessage(s);
                  if (nextIndex < suggestions.length) {
                    const rotateTo = nextIndex;
                    setVisibleIndices((prev) =>
                      prev.map((v, i) => (i === slotIdx ? rotateTo : v))
                    );
                    setNextIndex((n) => n + 1);
                  }
                }}
                disabled={streaming || !clientId}
                className="w-full text-left py-2 text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)] border-b border-[var(--border)] transition-colors flex items-center justify-between disabled:opacity-40 cursor-pointer"
              >
                <span className="line-clamp-2">{s}</span>
                <span className="text-[var(--ink-muted)] ml-2 shrink-0">→</span>
              </button>
            );
          })}
        </div>

        <div className="mt-auto pb-6">
          <button
            onClick={requestMorningBrief}
            disabled={streaming}
            className="w-full py-2.5 bg-[var(--accent)] text-white text-sm font-medium tracking-[0.08em] hover:bg-[var(--accent-dark)] transition-colors disabled:opacity-50"
          >
            MORNING BRIEF
          </button>
        </div>
      </div>

      {/* Right conversation area */}
      <div className="flex flex-col">
        <div
          ref={scrollRef}
          className="panel-scroll flex-1 overflow-y-auto px-8 py-6 space-y-6"
          style={{ maxHeight: 'calc(100vh - 3rem - 56px)' }}
        >
          {messages.length === 0 && (
            <div className="text-center pt-20">
              <p className="font-display text-2xl font-semibold text-[var(--ink)]">Intelligence Agent</p>
              <p className="text-sm text-[var(--ink-muted)] mt-2">
                Ask questions about SA political sentiment, entity analysis, or request a morning brief.
              </p>
            </div>
          )}
          {messages.map((msg, i) => (
            <div key={i} className={msg.role === 'user' ? 'flex justify-end' : ''}>
              {msg.role === 'assistant' ? (
                <div className="max-w-2xl">
                  <span className="label-caps text-[var(--accent)] text-[0.625rem] mb-1 block">PULSE</span>
                  <div className="text-sm text-[var(--ink)] leading-relaxed whitespace-pre-wrap">
                    {msg.content}
                    {streaming && i === messages.length - 1 && (
                      <span className="inline-block w-[2px] h-[14px] bg-[var(--accent)] ml-0.5 animate-blink" />
                    )}
                  </div>
                </div>
              ) : (
                <div className="max-w-md bg-[var(--bg-elevated)] border border-[var(--border)] px-4 py-3">
                  <p className="text-sm text-[var(--ink)]">{msg.content}</p>
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Input */}
        <div className="border-t border-[var(--border)] px-8 py-3 flex items-center gap-3">
          <input
            id="agent-input"
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendMessage(input);
              }
            }}
            placeholder="Ask the intelligence analyst..."
            className="flex-1 bg-transparent border border-[var(--border-strong)] px-4 py-2 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
            disabled={streaming}
          />
          <button
            onClick={() => sendMessage(input)}
            disabled={streaming || !input.trim() || !clientId}
            className="text-sm font-medium text-[var(--ink-muted)] hover:text-[var(--accent)] transition-colors disabled:opacity-30 tracking-[0.08em]"
          >
            SEND
          </button>
        </div>
      </div>
    </div>
    </div>
  );
}
