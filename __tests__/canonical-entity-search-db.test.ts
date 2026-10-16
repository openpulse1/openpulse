import { readFileSync } from 'node:fs';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { localDatabase, literal } from './fixtures/institution-acceptance/database';
const enabled = Boolean(process.env.ENTITY_TEST_CONTAINER);
describe.skipIf(!enabled)('canonical entity search against PostgreSQL', () => {
  let database: ReturnType<typeof localDatabase>;
  beforeAll(() => {
    database = localDatabase();
    database.admin(readFileSync('supabase/migrations/20261016065701_canonical_entity_search.sql', 'utf8'));
    database.admin(`insert into entities(name,slug,type) select 'A Entity '||n,'entity-'||n,'company' from generate_series(1,600) n;
      insert into entities(name,slug,type,keywords,metadata,active) values
      ('Zulu Holdings','zulu','company',array['mining'],'{"aliases":["ZH"]}',true),
      ('José Fūkîlé','jose','person','{}','{}',true),
      ('African National Congress','anc','political_party',array['water'],'{"aliases":["ANC"]}',true),
      ('Hidden Zulu','hidden','company','{}','{}',false);`);
  });
  afterAll(() => database?.close());
  const search = (text: string) => JSON.parse(database.admin(`set role service_role; select coalesce(jsonb_agg(x),'[]') from search_canonical_entities(${literal(text)}) x; reset role;`));
  it('finds records beyond the old first-500 boundary', () => expect(search('Zulu')).toEqual([expect.objectContaining({ name: 'Zulu Holdings' })]));
  it('preserves Unicode names and prefix typing', () => expect(search('José Fūk')).toEqual([expect.objectContaining({ name: 'José Fūkîlé' })]));
  it('retains aliases and topic discovery', () => {
    expect(search('ZH')[0].name).toBe('Zulu Holdings');
    expect(search('water')[0].name).toBe('African National Congress');
  });
  it('bounds results and rejects punctuation-only and excessive queries', () => {
    expect(search('Entity')).toHaveLength(10);
    expect(search("' & | :*")).toEqual([]);
    expect(search('x'.repeat(81))).toEqual([]);
  });
  it('denies direct anonymous execution', () => expect(() => database.admin("set role anon; select * from search_canonical_entities('Zulu');")).toThrow());
});
