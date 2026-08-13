import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  extractGroundedMemories,
  MAX_MEMORIES_PER_RESPONSE,
  MAX_MEMORY_KEY_CHARS,
  MAX_MEMORY_VALUE_CHARS,
  persistGroundedMemories,
} from '@/lib/ai/agent-data-lifecycle';

const MIGRATION = readFileSync(
  join(
    process.cwd(),
    'supabase/migrations/20260730205910_enforce_agent_data_lifecycle.sql'
  ),
  'utf8'
);

const RETENTION_ACTIVATION_MIGRATION = readFileSync(
  join(
    process.cwd(),
    'supabase/migrations/20260811140507_run_initial_agent_retention_purge.sql'
  ),
  'utf8'
);

const CHAT_ROUTE = readFileSync(
  join(process.cwd(), 'app/api/agent/chat/route.ts'),
  'utf8'
);

const AGENT_CONTEXT = readFileSync(
  join(process.cwd(), 'lib/ai/agent-context.ts'),
  'utf8'
);

function rpcClient(result: { error: unknown } = { error: null }) {
  const rpc = vi.fn(async () => result);
  return { db: { rpc } as unknown as SupabaseClient, rpc };
}

describe('grounded client memories', () => {
  it('accepts a bounded value present in the current user message', () => {
    const memories = extractGroundedMemories(
      '[REMEMBER: Focus Region = Gauteng metros]',
      'Please focus future analysis on Gauteng metros.'
    );

    expect(memories).toEqual([{ key: 'focus region', value: 'Gauteng metros' }]);
  });

  it('compares grounding case-insensitively with normalized whitespace', () => {
    const memories = extractGroundedMemories(
      '[REMEMBER:region=kwaZulu-Natal   politics]',
      'Track KWAZULU-NATAL politics for me.'
    );

    expect(memories).toEqual([{ key: 'region', value: 'kwaZulu-Natal politics' }]);
  });

  it('rejects a fact that appears only in the response', () => {
    expect(
      extractGroundedMemories(
        '[REMEMBER:private_fact=The client supports Entity X]',
        'What happened in Parliament today?'
      )
    ).toEqual([]);
  });

  it('does not ground against prior conversation or retrieved context', () => {
    const response = [
      'Earlier context said the preferred topic was coalitions.',
      '[REMEMBER:topic=coalitions]',
    ].join('\n');

    expect(extractGroundedMemories(response, 'Show me today\'s alerts.')).toEqual([]);
  });

  it('submits at most three distinct memories', () => {
    const response = [
      '[REMEMBER:a=one]',
      '[REMEMBER:b=two]',
      '[REMEMBER:c=three]',
      '[REMEMBER:d=four]',
    ].join(' ');

    const memories = extractGroundedMemories(
      response,
      'Please remember one, two, three and four.'
    );

    expect(memories).toHaveLength(MAX_MEMORIES_PER_RESPONSE);
    expect(memories.map((memory) => memory.key)).toEqual(['a', 'b', 'c']);
  });

  it('deduplicates normalized keys and keeps the latest accepted value', () => {
    const memories = extractGroundedMemories(
      '[REMEMBER: Focus   Area =Gauteng] [REMEMBER:focus area=Limpopo]',
      'My focus can be Gauteng or Limpopo.'
    );

    expect(memories).toEqual([{ key: 'focus area', value: 'Limpopo' }]);
  });

  it('rejects an over-long key', () => {
    const key = 'k'.repeat(MAX_MEMORY_KEY_CHARS + 1);
    expect(extractGroundedMemories(`[REMEMBER:${key}=Gauteng]`, 'Gauteng')).toEqual([]);
  });

  it('rejects an over-long value', () => {
    const value = 'v'.repeat(MAX_MEMORY_VALUE_CHARS + 1);
    expect(extractGroundedMemories(`[REMEMBER:key=${value}]`, value)).toEqual([]);
  });

  it('rejects control characters', () => {
    expect(
      extractGroundedMemories('[REMEMBER:focus\tarea=Gauteng]', 'Gauteng')
    ).toEqual([]);
  });

  it('ignores malformed and empty tags', () => {
    expect(
      extractGroundedMemories(
        '[REMEMBER:no equals] [REMEMBER:=value] [REMEMBER:key= ]',
        'value'
      )
    ).toEqual([]);
  });
});

describe('bounded memory persistence', () => {
  it('calls the lifecycle RPC with the server-derived client and candidates', async () => {
    const { db, rpc } = rpcClient();

    await persistGroundedMemories(
      db,
      'client-server-derived',
      '[REMEMBER:region=Gauteng]',
      'Focus on Gauteng.'
    );

    expect(rpc).toHaveBeenCalledWith('upsert_bounded_client_memories', {
      p_client_id: 'client-server-derived',
      p_memories: [{ key: 'region', value: 'Gauteng' }],
    });
  });

  it('does not call the database when no memory is grounded', async () => {
    const { db, rpc } = rpcClient();

    await persistGroundedMemories(
      db,
      'client-1',
      '[REMEMBER:region=Gauteng]',
      'Show alerts.'
    );

    expect(rpc).not.toHaveBeenCalled();
  });

  it('surfaces an RPC error to the caller for non-fatal handling', async () => {
    const failure = { code: '42501' };
    const { db } = rpcClient({ error: failure });

    await expect(
      persistGroundedMemories(
        db,
        'client-1',
        '[REMEMBER:region=Gauteng]',
        'Focus on Gauteng.'
      )
    ).rejects.toBe(failure);
  });
});

describe('lifecycle migration contract', () => {
  it('uses invoker rights and an empty search path for all three functions', () => {
    expect(MIGRATION.match(/security invoker/g)).toHaveLength(3);
    expect(MIGRATION.match(/set search_path = ''/g)).toHaveLength(3);
    expect(MIGRATION).not.toMatch(/security definer/i);
    expect(MIGRATION).not.toMatch(/create\s+or\s+replace\s+function/i);
  });

  it('does not invoke the purge during migration apply', () => {
    const calls = MIGRATION.match(/purge_expired_agent_data\s*\(/g) ?? [];
    // Signature precondition, CREATE, REVOKE and GRANT only.
    expect(calls).toHaveLength(4);
    expect(MIGRATION).not.toMatch(/select\s+public\.purge_expired_agent_data/i);
  });

  it('encodes every approved retention period', () => {
    expect(MIGRATION).toContain("agent_query_log\n  where created_at < p_now - interval '30 days'");
    expect(MIGRATION).toContain("agent_queries\n  where created_at < p_now - interval '90 days'");
    expect(MIGRATION).toContain("agent_sessions\n  where updated_at < p_now - interval '30 days'");
    expect(MIGRATION).toContain("client_memory\n  where updated_at < p_now - interval '365 days'");
    expect(MIGRATION).toContain("client_preferences\n  where updated_at < p_now - interval '365 days'");
    expect(MIGRATION).toContain("agent_feedback\n  where created_at < p_now - interval '365 days'");
  });

  it('makes feedback tenant-owned and independent of query retention', () => {
    expect(MIGRATION).toContain('add column client_id uuid not null');
    expect(MIGRATION).toContain('references public.clients(id)');
    expect(MIGRATION).toContain('foreign key (query_id, client_id)');
    expect(MIGRATION).toContain('references public.agent_queries(id, client_id)');
    expect(MIGRATION).toContain('on delete set null (query_id)');
    expect(MIGRATION).toContain('if (select count(*) from public.agent_feedback) <> 0');
  });

  it('grants lifecycle execution only to service_role', () => {
    expect(MIGRATION.match(/from public, anon, authenticated/g)).toHaveLength(3);
    expect(MIGRATION.match(/to service_role;/g)).toHaveLength(3);
  });

  it('serializes bounded writes and prunes beyond fifty rows', () => {
    expect(MIGRATION).toContain('pg_advisory_xact_lock');
    expect(MIGRATION).toContain('offset 50');
    expect(MIGRATION).toContain('p_memories may contain at most 3 entries');
  });
});

describe('retention activation migration contract', () => {
  it('uses one stable cutoff and locks every lifecycle table before counting', () => {
    expect(RETENTION_ACTIVATION_MIGRATION).toContain(
      'cutoff_time timestamptz := statement_timestamp()'
    );
    expect(RETENTION_ACTIVATION_MIGRATION).toContain(
      'in share row exclusive mode'
    );
    for (const table of [
      'agent_query_log',
      'agent_queries',
      'agent_sessions',
      'client_memory',
      'client_preferences',
      'agent_feedback',
    ]) {
      expect(RETENTION_ACTIVATION_MIGRATION).toContain(`public.${table}`);
    }
  });

  it('calls the reviewed purge function exactly once', () => {
    expect(
      RETENTION_ACTIVATION_MIGRATION.match(
        /select public\.purge_expired_agent_data\(cutoff_time\)/g
      )
    ).toHaveLength(1);
  });

  it('compares every returned count and verifies no eligible row remains', () => {
    for (const key of [
      'agent_query_log',
      'agent_queries',
      'agent_sessions',
      'client_memory',
      'client_preferences',
      'agent_feedback',
    ]) {
      expect(RETENTION_ACTIVATION_MIGRATION).toContain(
        `purge_result ->> '${key}'`
      );
    }
    expect(RETENTION_ACTIVATION_MIGRATION).toContain(
      "raise exception 'Retention verification failed: % eligible rows remain'"
    );
  });
});

describe('application lifecycle wiring', () => {
  it('does not write the deprecated query log', () => {
    expect(CHAT_ROUTE).not.toContain(".from('agent_query_log')");
  });

  it('persists memory through the bounded lifecycle helper', () => {
    expect(CHAT_ROUTE).toContain('persistGroundedMemories(db, clientId, rawText, queryText)');
    expect(CHAT_ROUTE).not.toContain(".from('client_memory').upsert");
  });

  it('loads at most fifty client-scoped memories newest first', () => {
    const memoryQuery = AGENT_CONTEXT.match(
      /\.from\('client_memory'\)[\s\S]{0,300}?\.eq\('client_id', clientId\)[\s\S]{0,200}?\.order\('updated_at', \{ ascending: false \}\)[\s\S]{0,100}?\.limit\(50\)/
    );
    expect(memoryQuery).not.toBeNull();
  });
});
