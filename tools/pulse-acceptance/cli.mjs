import fs from 'node:fs/promises';
import { scoreRun, validatePack } from './harness.mjs';

async function main() {
  const [command, packFile, capturesFile, reviewsFile, outputFile] = process.argv.slice(2);
  if (command === 'freeze' && packFile && !capturesFile) {
    const pack = JSON.parse(await fs.readFile(packFile, 'utf8'));
    console.log(JSON.stringify({ pack_sha256: validatePack(pack), cases: pack.cases.length, sources: pack.sources.length }));
    return;
  }
  if (command !== 'score' || !packFile || !capturesFile || !reviewsFile || !outputFile) {
    throw new Error('Usage: node cli.mjs freeze PACK | node cli.mjs score PACK CAPTURES REVIEWS NEW_REPORT');
  }
  const [pack, captures, reviews] = await Promise.all([packFile, capturesFile, reviewsFile].map(async file => JSON.parse(await fs.readFile(file, 'utf8'))));
  const report = scoreRun(pack, captures, reviews);
  await fs.writeFile(outputFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ report: outputFile, gate: report.release_gate, captures: report.captures.length,
    missing: report.missing_critical_deployed_repetitions.length, pack_sha256: report.pack_sha256 }));
  if (report.release_gate !== 'pass') process.exitCode = 1;
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
