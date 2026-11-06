import { spawnSync } from 'node:child_process';
import { mkdtempSync,readFileSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { beforeAll,afterAll,it,expect } from 'vitest';
import { prepareReconciliation,writeReconciliationPackage } from '@/lib/entities/non-parliament-evidence';
import { loadInstitutionRegisterCollection } from '@/lib/entities/connectors/institutions';
// The captured receipts are dated; prepare them at the capture-time clock so the test does not expire.
import { NOW } from './fixtures/non-parliament-v2/harness';
const dir=mkdtempSync(join(tmpdir(),'corpus-cli-'));
const register=join(dir,'register.json'),input=resolve('__tests__/fixtures/institution-corpus/synthetic.jsonl'),output=join(dir,'output');
function run(...args:string[]) {
  return spawnSync(process.execPath,['--import','tsx','--import',resolve('__tests__/fixtures/non-parliament-v2/fixed-clock.mjs'),'scripts/prepare-institution-corpus.ts',...args],{encoding:'utf8',timeout:20000});
}
beforeAll(()=>{
  const base=resolve('__tests__/fixtures/non-parliament-v2'),census=join(base,'canonical-entities.json'),manifest=join(base,'captures.json'),pkg=join(dir,'package.json');
  writeReconciliationPackage(prepareReconciliation(census,manifest,NOW),pkg);
  writeFileSync(register,JSON.stringify(loadInstitutionRegisterCollection(pkg,census,manifest,NOW)));
});
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
it('prepares through a real subprocess',()=>{
  const result=run('prepare',register,input,output);expect(result.stderr).toBe('');expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).manifest.connectionsAccepted).toBeGreaterThan(0);
},25000);
it('verifies and summarizes reconstructed outputs',()=>{
  const verified=run('verify',register,input,output);expect(verified.status).toBe(0);expect(JSON.parse(verified.stdout).valid).toBe(true);
  const summary=run('summary',register,input,output);expect(summary.status).toBe(0);expect(JSON.parse(summary.stdout).recordsRead).toBe(14);
},25000);
it('refuses a second preparation without overwriting',()=>{
  expect(run('prepare',register,input,output).status).toBe(1);
},25000);
it('rejects same-count altered connections and refuses their summary',()=>{
  const path=join(output,'connections.jsonl');const rows=readFileSync(path,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  rows[0].identityKey='a'.repeat(64);writeFileSync(path,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  expect(run('verify',register,input,output).status).toBe(1);
  expect(run('summary',register,input,output).status).toBe(1);
},25000);
it('rejects incomplete commands',()=>{expect(run('prepare').status).toBe(1);},25000);
