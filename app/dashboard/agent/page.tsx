'use client';

import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

function PulseTypingIndicator() {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="PULSE is generating a response"
      className="inline-flex items-center gap-1.5 rounded-sm border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-2"
    >
      {[0, 1, 2].map((dot) => (
        <span
          key={dot}
          className="h-1.5 w-1.5 rounded-full bg-[var(--accent)] animate-pulse-dot"
          style={{ animationDelay: `${dot * 180}ms` }}
        />
      ))}
      <span className="sr-only">PULSE is generating a response</span>
    </div>
  );
}

export default function AgentPage() {
  const [clientReady, setClientReady] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [visibleIndices, setVisibleIndices] = useState<number[]>([0, 1, 2, 3, 4, 5]);
  const [nextIndex, setNextIndex] = useState(6);
  const scrollRef = useRef<HTMLDivElement>(null);
  const prefilledPromptRef = useRef<string | null>(null);
  const searchParams = useSearchParams();
  const entityIdParam = searchParams?.get('entityId') ?? null;
  const articleIdParam = searchParams?.get('articleId') ?? null;
  const promptParam = searchParams?.get('prompt') ?? null;

  useEffect(() => {
    fetch('/api/dashboard/me')
      .then((r) => r.json())
      .then((data) => setClientReady(Boolean(data.client_id)))
      .catch(() => setClientReady(false));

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

  useEffect(() => {
    if (!promptParam || prefilledPromptRef.current === promptParam) return;
    setInput(promptParam);
    prefilledPromptRef.current = promptParam;
  }, [promptParam]);

  const sendMessage = async (text: string) => {
    if (!text.trim() || streaming || !clientReady) return;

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
          message: text.trim(),
          request_type: 'query',
          conversation_history: messages.map((m) => ({ role: m.role, content: m.content })),
          ...(articleIdParam ? { articleId: articleIdParam } : {}),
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
    <div className="-mx-8 -mt-6 h-[calc(100vh-3rem)] min-h-0 overflow-hidden">
    <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-0 lg:grid-cols-[240px_minmax(0,1fr)] lg:grid-rows-none">
      {/* Left context panel */}
      <div className="min-h-0 border-b border-[var(--border)] px-5 pt-6 flex flex-col overflow-hidden lg:border-b-0 lg:border-r">
        <h2 className="label-caps mb-1">INTELLIGENCE ANALYST</h2>
        <p className="label-caps text-[var(--accent)] mb-4">PULSE — AI-POWERED ANALYSIS</p>
        <hr className="border-[var(--border)] mb-4" />

        <h3 className="label-caps mb-3">SUGGESTED QUERIES</h3>
        <div className="min-h-0 flex-1 space-y-0 overflow-y-auto pr-1 panel-scroll">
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
                disabled={streaming || !clientReady}
                className="w-full text-left py-2 text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)] border-b border-[var(--border)] transition-colors flex items-start gap-2 disabled:opacity-40 cursor-pointer"
              >
                <span className="min-w-0 flex-1 whitespace-normal break-words leading-snug line-clamp-2">{s}</span>
                <span className="text-[var(--ink-muted)] mt-0.5 shrink-0">→</span>
              </button>
            );
          })}
        </div>

        <div className="mt-auto shrink-0 pb-6 pt-4">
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
      <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
        <div
          ref={scrollRef}
          className="panel-scroll min-h-0 flex-1 overflow-y-auto px-6 py-6 space-y-6 lg:px-8"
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
                <div className="max-w-3xl">
                  <span className="label-caps text-[var(--accent)] text-[0.625rem] mb-1 block">PULSE</span>
                  <div className="text-sm text-[var(--ink)] leading-relaxed whitespace-pre-wrap break-words">
                    {msg.content || (streaming && i === messages.length - 1 ? <PulseTypingIndicator /> : null)}
                    {msg.content && streaming && i === messages.length - 1 && (
                      <span className="inline-block w-[2px] h-[14px] bg-[var(--accent)] ml-0.5 animate-blink" />
                    )}
                  </div>
                </div>
              ) : (
                <div className="max-w-[min(28rem,100%)] bg-[var(--bg-elevated)] border border-[var(--border)] px-4 py-3">
                  <p className="text-sm text-[var(--ink)] break-words">{msg.content}</p>
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Input */}
        <div className="shrink-0 border-t border-[var(--border)] px-6 py-3 flex items-center gap-3 lg:px-8">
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
            className="min-w-0 flex-1 bg-transparent border border-[var(--border-strong)] px-4 py-2 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
            disabled={streaming}
          />
          <button
            onClick={() => sendMessage(input)}
            disabled={streaming || !input.trim() || !clientReady}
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
// test deploy Wed Apr 29 12:37:53 SAST 2026
// test deploy Wed Apr 29 12:50:42 SAST 2026
// test deploy Wed Apr 29 13:05:53 SAST 2026
