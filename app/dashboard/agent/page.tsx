'use client';

import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

interface ParsedBrief {
  body: string;
  actionable: string | null;
  confidence: string | null;
  sources: string | null;
}

// Pulse responses stream as plain text; surface confidence, sources, and an
// actionable-signal section in the brief chrome when the text carries them.
function parseBrief(content: string): ParsedBrief {
  let body = content;
  let actionable: string | null = null;
  const actionableMatch = body.match(/(?:^|\n)[ \t]*\**actionable signal\**[ \t:-]*\n?/i);
  if (actionableMatch && typeof actionableMatch.index === 'number') {
    actionable = body.slice(actionableMatch.index + actionableMatch[0].length).trim() || null;
    body = body.slice(0, actionableMatch.index).trimEnd();
  }
  const confMatch = content.match(/confidence[:\s]+([01](?:\.\d+)?)/i);
  const srcMatch = content.match(/sources?[:\s]+([^\n]+)/i);
  return {
    body,
    actionable,
    confidence: confMatch ? confMatch[1] : null,
    sources: srcMatch ? srcMatch[1].trim() : null,
  };
}

function PulseTypingIndicator() {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="PULSE is generating a response"
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
    >
      {[0, 1, 2].map((dot) => (
        <span
          key={dot}
          className="op-pulse"
          style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: 'var(--op-brand)',
            display: 'inline-block',
            animationDelay: `${dot * 180}ms`,
          }}
        />
      ))}
      <span className="sr-only">PULSE is generating a response</span>
    </div>
  );
}

function BriefMessage({
  subject,
  content,
  isStreaming,
}: {
  subject: string;
  content: string;
  isStreaming: boolean;
}) {
  const parsed = parseBrief(content);
  const confidenceValue = parsed.confidence ? Number.parseFloat(parsed.confidence) : null;

  return (
    <div className="op-brief">
      <div>
        <div className="op-subject-lbl">Subject</div>
        <div className="op-subject">{subject}</div>
      </div>
      {(parsed.confidence !== null || parsed.sources !== null) && (
        <div className="op-brief-meta">
          {parsed.confidence !== null && (
            <>
              Confidence:{' '}
              <span
                className="op-conf"
                style={{
                  color:
                    confidenceValue !== null && confidenceValue >= 0.75
                      ? 'var(--op-positive)'
                      : 'var(--op-neutral)',
                }}
              >
                {parsed.confidence}
              </span>
            </>
          )}
          {parsed.confidence !== null && parsed.sources !== null && ' · '}
          {parsed.sources !== null && <span className="op-sources">Sources: {parsed.sources}</span>}
        </div>
      )}
      <hr className="op-brief-sep" />
      <div className="op-brief-body">
        {content && (
          <p>
            {parsed.body}
            {isStreaming && <span className="op-cursor">&nbsp;</span>}
          </p>
        )}
        {!content && isStreaming && <PulseTypingIndicator />}
      </div>
      {parsed.actionable !== null && (
        <div className="op-actionable">
          <div className="op-a-lbl">Actionable Signal</div>
          <div className="op-a-text">{parsed.actionable}</div>
        </div>
      )}
    </div>
  );
}

export default function AgentPage() {
  const searchParams = useSearchParams();
  const entityIdParam = searchParams?.get('entityId') ?? null;
  const articleIdParam = searchParams?.get('articleId') ?? null;
  const promptParam = searchParams?.get('prompt') ?? null;

  const [clientReady, setClientReady] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState(() => promptParam ?? '');
  const [streaming, setStreaming] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [visibleIndices, setVisibleIndices] = useState<number[]>([0, 1, 2, 3, 4, 5]);
  const [nextIndex, setNextIndex] = useState(6);
  const scrollRef = useRef<HTMLDivElement>(null);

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

  const handleSuggestionClick = (suggestion: string, slotIdx: number) => {
    sendMessage(suggestion);
    if (nextIndex < suggestions.length) {
      const rotateTo = nextIndex;
      setVisibleIndices((prev) => prev.map((v, i) => (i === slotIdx ? rotateTo : v)));
      setNextIndex((n) => n + 1);
    }
  };

  return (
    <div className="-mx-8 -mt-6 op-agent-grid">
      <style>{`
        .op-agent-grid {
          height: calc(100vh - 3rem);
          min-height: 0;
          overflow: hidden;
          display: grid;
          grid-template-columns: 260px minmax(0, 1fr);
          background: var(--op-bg);
        }
        .op-query-panel {
          display: flex;
          flex-direction: column;
          min-height: 0;
          border-right: 1px solid var(--op-border);
        }
        .op-panel-title {
          padding: var(--op-gap-md);
          font-size: 9px;
          letter-spacing: 0.1em;
          text-transform: uppercase;
          color: var(--op-text-label);
          border-bottom: 1px solid var(--op-border);
        }
        .op-panel-title .op-pulse-name { color: var(--op-brand); }
        .op-query-list { flex: 1; overflow-y: auto; min-height: 0; }
        .op-query-item {
          width: 100%;
          text-align: left;
          background: none;
          min-height: 40px;
          padding: 8px var(--op-gap-md);
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          font-size: 13px;
          font-family: var(--op-font-body);
          color: var(--op-text-label);
          border: none;
          border-bottom: 1px solid var(--op-border);
          cursor: pointer;
          transition: background var(--op-motion-fast), color var(--op-motion-fast);
        }
        .op-query-item:hover { background: var(--op-surface-alt); color: var(--op-text-primary); }
        .op-query-item:disabled { opacity: 0.4; cursor: default; }
        .op-query-item .op-arrow { color: var(--op-brand); opacity: 0; transition: opacity var(--op-motion-fast); }
        .op-query-item:hover .op-arrow { opacity: 1; }
        .op-brief-btn {
          display: block;
          width: 100%;
          background: var(--op-brand);
          color: var(--op-on-brand);
          border: none;
          border-radius: var(--op-radius-none);
          padding: 14px;
          font-family: var(--op-font-body);
          font-size: 11px;
          letter-spacing: 0.1em;
          text-transform: uppercase;
          cursor: pointer;
          transition: opacity var(--op-motion-fast);
        }
        .op-brief-btn:hover { opacity: 0.9; }
        .op-brief-btn:disabled { opacity: 0.5; cursor: default; }
        .op-response-panel { display: flex; flex-direction: column; min-height: 0; min-width: 0; }
        .op-response-scroll { flex: 1; overflow-y: auto; min-height: 0; padding: var(--op-gap-lg); }
        .op-brief {
          background: var(--op-surface);
          border: 1px solid var(--op-border);
          border-radius: var(--op-radius-sm);
          padding: var(--op-gap-md);
          max-width: 720px;
        }
        .op-subject-lbl {
          font-size: 9px;
          letter-spacing: 0.1em;
          text-transform: uppercase;
          color: var(--op-text-label);
        }
        .op-subject { margin-top: 2px; font-size: 13px; font-weight: 500; color: var(--op-text-primary); }
        .op-brief-meta { margin-top: 8px; font-size: 11px; color: var(--op-text-label); }
        .op-brief-meta .op-conf { font-family: var(--op-font-data); }
        .op-brief-meta .op-sources { color: var(--op-text-meta); }
        .op-brief-sep { border: none; border-top: 1px solid var(--op-border); margin: 12px 0; }
        .op-brief-body p {
          font-size: 13px;
          line-height: 1.6;
          color: var(--op-text-primary);
          white-space: pre-wrap;
          overflow-wrap: break-word;
        }
        .op-cursor {
          display: inline-block;
          width: 7px;
          background: var(--op-text-primary);
          animation: op-blink 0.9s steps(1) infinite;
        }
        @keyframes op-blink { 50% { opacity: 0; } }
        .op-actionable {
          margin-top: 12px;
          border-left: 2px solid var(--op-neutral);
          background: var(--op-surface-alt);
          padding: 12px 12px 12px 14px;
        }
        .op-a-lbl { font-size: 9px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--op-neutral); }
        .op-a-text { margin-top: 4px; font-size: 12px; color: var(--op-text-primary); line-height: 1.5; }
        .op-user-msg {
          max-width: min(28rem, 100%);
          margin-left: auto;
          background: var(--op-surface);
          border: 1px solid var(--op-border);
          border-radius: var(--op-radius-sm);
          padding: 12px var(--op-gap-md);
          font-size: 13px;
          color: var(--op-text-primary);
          overflow-wrap: break-word;
        }
        .op-msg + .op-msg { margin-top: var(--op-gap-lg); }
        .op-empty-state { text-align: center; padding-top: 80px; }
        .op-empty-state h2 {
          font-family: var(--op-font-display);
          font-size: 24px;
          font-weight: 600;
          color: var(--op-text-primary);
        }
        .op-empty-state p { margin-top: 8px; font-size: 13px; color: var(--op-text-label); }
        .op-input-bar {
          display: flex;
          gap: var(--op-gap-sm);
          padding: var(--op-gap-md) var(--op-gap-lg);
          border-top: 1px solid var(--op-border);
        }
        .op-input-bar input {
          flex: 1;
          min-width: 0;
          background: var(--op-surface);
          border: 1px solid var(--op-border);
          border-radius: var(--op-radius-none);
          padding: 14px;
          font-family: var(--op-font-body);
          font-size: 13px;
          color: var(--op-text-primary);
        }
        .op-input-bar input::placeholder { color: var(--op-text-label); }
        .op-input-bar input:focus { outline: none; border-color: var(--op-text-label); }
        .op-input-bar input:disabled { opacity: 0.5; }
        .op-input-bar button {
          background: var(--op-surface);
          border: 1px solid var(--op-border);
          border-radius: var(--op-radius-none);
          padding: 14px 20px;
          font-family: var(--op-font-body);
          font-size: 10px;
          letter-spacing: 0.1em;
          text-transform: uppercase;
          color: var(--op-brand);
          cursor: pointer;
          transition: background var(--op-motion-fast);
        }
        .op-input-bar button:hover { background: var(--op-surface-alt); }
        .op-input-bar button:disabled { opacity: 0.3; cursor: default; }
        @media (max-width: 1024px) {
          .op-agent-grid { grid-template-columns: 1fr; grid-template-rows: auto minmax(0, 1fr); }
          .op-query-panel { border-right: none; border-bottom: 1px solid var(--op-border); max-height: 40vh; }
        }
      `}</style>

      <div className="op-query-panel">
        <div className="op-panel-title">
          <span className="op-pulse-name">Pulse</span> — Intelligence Analyst
          <div style={{ marginTop: 6 }}>Suggested Queries</div>
        </div>
        <div className="op-query-list">
          {visibleIndices.map((sugIdx, slotIdx) => {
            const s = suggestions[sugIdx];
            if (!s) return null;
            return (
              <button
                key={`${slotIdx}-${sugIdx}`}
                onClick={() => handleSuggestionClick(s, slotIdx)}
                disabled={streaming || !clientReady}
                className="op-query-item"
              >
                <span style={{ minWidth: 0, flex: 1, whiteSpace: 'normal', lineHeight: 1.35 }}>{s}</span>
                <span className="op-arrow">→</span>
              </button>
            );
          })}
        </div>
        <button onClick={requestMorningBrief} disabled={streaming} className="op-brief-btn">
          Morning Brief
        </button>
      </div>

      <div className="op-response-panel">
        <div ref={scrollRef} className="op-response-scroll">
          {messages.length === 0 && (
            <div className="op-empty-state">
              <h2>Intelligence Agent</h2>
              <p>Ask questions about SA political sentiment, entity analysis, or request a morning brief.</p>
            </div>
          )}
          {messages.map((msg, i) => (
            <div key={i} className="op-msg">
              {msg.role === 'assistant' ? (
                <BriefMessage
                  subject={messages[i - 1]?.content ?? 'Intelligence query'}
                  content={msg.content}
                  isStreaming={streaming && i === messages.length - 1}
                />
              ) : (
                <div className="op-user-msg">{msg.content}</div>
              )}
            </div>
          ))}
        </div>

        <div className="op-input-bar">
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
            disabled={streaming}
          />
          <button onClick={() => sendMessage(input)} disabled={streaming || !input.trim() || !clientReady}>
            Send
          </button>
        </div>
      </div>
    </div>
  );
}
