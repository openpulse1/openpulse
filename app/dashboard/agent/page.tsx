'use client';

import { useEffect, useRef, useState } from 'react';
import { Send, Zap } from 'lucide-react';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

export default function AgentPage() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [pipelineStats, setPipelineStats] = useState({ total: 0, feeds: 0 });
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetch('/api/dashboard/status')
      .then((r) => r.ok ? r.json() : null)
      .then((d) => {
        if (d) setPipelineStats({ total: d.total_articles ?? 0, feeds: d.active_feed_count ?? 0 });
      })
      .catch(() => {});

    // Load suggestions
    fetch('/api/dashboard/suggestions')
      .then((r) => r.ok ? r.json() : null)
      .then((d) => {
        if (d?.suggestions) setSuggestions(d.suggestions);
      })
      .catch(() => {
        setSuggestions([
          'Give me my morning intelligence brief',
          'Which entity is most at risk?',
          'What narrative shifts happened this week?',
          'Compare ANC and DA sentiment trends',
        ]);
      });
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const sendMessage = async (text: string) => {
    if (!text.trim() || streaming) return;
    const userMsg: Message = { role: 'user', content: text.trim() };
    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    setStreaming(true);

    const assistantMsg: Message = { role: 'assistant', content: '' };
    setMessages((prev) => [...prev, assistantMsg]);

    try {
      const res = await fetch('/api/agent/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: 'default',
          message: text.trim(),
          request_type: 'query',
          conversation_history: messages.map((m) => ({ role: m.role, content: m.content })),
        }),
      });

      if (!res.ok) throw new Error('AI service error');

      const reader = res.body?.getReader();
      if (!reader) throw new Error('No stream');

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
                const updated = [...prev];
                const last = updated[updated.length - 1];
                if (last.role === 'assistant') {
                  updated[updated.length - 1] = { ...last, content: last.content + event.text };
                }
                return updated;
              });
            }
          } catch {
            // skip
          }
        }
      }
    } catch {
      setMessages((prev) => {
        const updated = [...prev];
        const last = updated[updated.length - 1];
        if (last.role === 'assistant' && !last.content) {
          updated[updated.length - 1] = { ...last, content: 'Failed to get response. Please try again.' };
        }
        return updated;
      });
    } finally {
      setStreaming(false);
    }
  };

  const handleMorningBrief = () => {
    sendMessage('Give me my morning intelligence brief');
  };

  return (
    <div className="grid grid-cols-[240px_1fr] gap-4 h-[calc(100vh-80px)] max-[900px]:grid-cols-1">
      {/* Left: Strategic Framework */}
      <div className="flex flex-col bg-[var(--bg-surface)] rounded-lg border border-[var(--border)] overflow-hidden max-[900px]:hidden">
        <div className="p-3 border-b border-[var(--border)]">
          <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--accent)] uppercase">
            Intelligence Terminal
          </h2>
        </div>
        <div className="flex-1 overflow-y-auto p-3 space-y-1.5">
          <p className="text-[10px] text-[var(--text-muted)] font-display tracking-wider uppercase mb-2">
            Suggested Queries
          </p>
          {suggestions.map((s, i) => (
            <button
              key={i}
              onClick={() => sendMessage(s)}
              className="w-full text-left px-3 py-2 text-xs text-[var(--text-secondary)] rounded-md hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] transition-colors"
            >
              {s}
            </button>
          ))}
        </div>
        <div className="p-3 border-t border-[var(--border)]">
          <div className="flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--positive)] animate-pulse-dot" />
            <span className="text-[10px] text-[var(--text-muted)] font-display tracking-wider uppercase">
              Live Signal Processing
            </span>
          </div>
          <p className="text-[10px] text-[var(--text-muted)] mt-1">
            Ingesting from {pipelineStats.feeds} feeds &middot; {pipelineStats.total.toLocaleString()} articles
          </p>
        </div>
      </div>

      {/* Main: Chat */}
      <div className="flex flex-col bg-[var(--bg-surface)] rounded-lg border border-[var(--border)] overflow-hidden">
        {/* Messages */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {messages.length === 0 && (
            <div className="flex flex-col items-center justify-center h-full text-center">
              <Zap size={32} className="text-[var(--accent)] mb-3 opacity-40" />
              <h3 className="font-display text-lg font-semibold text-[var(--text-primary)] mb-1">
                Intelligence Agent
              </h3>
              <p className="text-sm text-[var(--text-secondary)] max-w-md">
                Ask questions about SA political sentiment, entity risk, or narrative shifts. Your queries are answered using live pipeline data.
              </p>
            </div>
          )}
          {messages.map((msg, i) => (
            <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[80%] ${msg.role === 'user'
                ? 'bg-[var(--bg-elevated)] rounded-2xl rounded-br-sm px-4 py-2.5'
                : 'bg-[var(--bg-card)] border border-[var(--border)] border-l-2 border-l-[var(--accent)] rounded-2xl rounded-bl-sm px-4 py-2.5'
              }`}>
                {msg.role === 'assistant' && (
                  <span className="text-[9px] font-display font-semibold tracking-widest text-[var(--accent)] uppercase mb-1 block">
                    PULSE
                  </span>
                )}
                <div className="text-sm text-[var(--text-primary)] whitespace-pre-wrap">
                  {msg.content}
                  {streaming && i === messages.length - 1 && msg.role === 'assistant' && (
                    <span className="inline-block w-1.5 h-4 bg-[var(--accent)] ml-0.5 animate-pulse" />
                  )}
                </div>
              </div>
            </div>
          ))}
          <div ref={scrollRef} />
        </div>

        {/* Input */}
        <div className="p-3 border-t border-[var(--border)]">
          <div className="flex items-center gap-2">
            <button
              onClick={handleMorningBrief}
              className="shrink-0 px-3 py-2 bg-[var(--accent)] text-white text-xs font-medium rounded-md hover:brightness-110 transition-all"
            >
              Morning Brief
            </button>
            <div className="flex-1 flex items-center bg-[var(--bg-elevated)] rounded-lg px-3">
              <input
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && sendMessage(input)}
                placeholder="Deep-query current intelligence signals..."
                className="flex-1 bg-transparent py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
                disabled={streaming}
              />
              <button
                onClick={() => sendMessage(input)}
                disabled={streaming || !input.trim()}
                className="p-1.5 text-[var(--accent)] disabled:opacity-30 transition-opacity"
              >
                <Send size={16} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
