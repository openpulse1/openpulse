import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const repository = '/home/lunga/openpulse';
const review = '/home/lunga/openpulse-evidence/phase37-task1-capture-review-20261019-r2';
const retainedRoot = join(review, 'candidate-reader-runner');
const output = '/home/lunga/openpulse-evidence-private/main-reconcile-20261108/tree/__tests__/fixtures/person-identities/stall-investigation-20261020/evidence-overlay-dependency-review.json';
const manifest = JSON.parse(readFileSync(join(review, 'reviewed-task1-source-overlays.json'), 'utf8'));
const hash = value => createHash('sha256').update(value).digest('hex');
const evidencePath = 'lib/entities/evidence.ts';
const guard = '  if (profile.personIdentity && new Set([...candidates.values()].map(candidate => candidate.existingEntityId ?? candidate.identityKey)).size !== 1) return null;\n';
const current = readFileSync(join(repository, evidencePath), 'utf8');
const retained = readFileSync(join(retainedRoot, evidencePath), 'utf8');
const head = execFileSync('/usr/bin/git', ['-C', repository, 'show', manifest.pinnedHead + ':' + evidencePath], { encoding: 'utf8' });
if (current !== retained || current.split(guard).length !== 2 || manifest.overlays.length !== 16) {
  throw new Error('RETAINED_EVIDENCE_PROPOSAL_MISMATCH');
}
const sourceChecks = manifest.overlays.map(entry => {
  const currentSha256 = hash(readFileSync(join(repository, entry.path)));
  const retainedSha256 = hash(readFileSync(join(retainedRoot, entry.path)));
  if (currentSha256 !== entry.rawSha256 || retainedSha256 !== entry.rawSha256) {
    throw new Error('PROPOSED_OVERLAY_HASH_MISMATCH:' + entry.path);
  }
  return { path: entry.path, sha256: currentSha256, matches: true };
});
const imports = [];
for (const entry of manifest.overlays) {
  const filename = join(repository, entry.path), source = readFileSync(filename, 'utf8');
  const parsed = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  for (const node of parsed.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    if (node.moduleSpecifier.text !== './evidence') continue;
    const start = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
    imports.push({ path: entry.path, line: start.line + 1, text: node.getText(parsed),
      typeOnly: node.importClause?.isTypeOnly === true });
  }
}
const configPath = join(retainedRoot, 'tsconfig.json');
const config = ts.readConfigFile(configPath, ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
const parsedConfig = ts.parseJsonConfigFileContent(config.config, ts.sys, retainedRoot);
if (parsedConfig.errors.length) throw new Error('RETAINED_TYPESCRIPT_CONFIGURATION_INVALID');
const rootNames = manifest.overlays.map(entry => join(retainedRoot, entry.path));
const options = { ...parsedConfig.options, noEmit: true, incremental: false };
function compile(label, replacement) {
  const host = ts.createCompilerHost(options);
  const baseGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (filename, languageVersion, onError, shouldCreateNewSourceFile) =>
    resolve(filename) === join(retainedRoot, evidencePath)
      ? ts.createSourceFile(filename, replacement, languageVersion, true)
      : baseGetSourceFile(filename, languageVersion, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram({ rootNames, options, host });
  const diagnostics = ts.getPreEmitDiagnostics(program).map(diagnostic => {
    const position = diagnostic.file && diagnostic.start !== undefined
      ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start) : null;
    return { code: diagnostic.code, category: ts.DiagnosticCategory[diagnostic.category],
      path: diagnostic.file ? relative(retainedRoot, diagnostic.file.fileName) : null,
      line: position ? position.line + 1 : null, column: position ? position.character + 1 : null,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n') };
  });
  return { label, evidenceSha256: hash(replacement), errors: diagnostics.filter(item => item.category === 'Error').length,
    diagnostics, emittedFiles: 0, applicationExecuted: false };
}
const scenarios = [compile('retained proposal', current), compile('later guard excluded', current.replace(guard, '')),
  compile('entire evidence overlay excluded; HEAD module substituted in memory', head)];
const report = { status: 'OFFLINE_DEPENDENCY_FINDINGS', pinnedHead: manifest.pinnedHead, proposedOverlays: 16,
  sourceChecks, directImporters: imports, scenarios, guardRequiredForTypeDependencies: scenarios[1].errors !== 0,
  entireModuleExclusionTypeErrors: scenarios[2].errors, founderRuling: 'PENDING',
  scope: 'Compiler source substitution in memory over preserved files; no candidate assembly, clone, SQL, application execution or source mutation' };
writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ status: report.status, directImporters: imports,
  scenarios: scenarios.map(item => ({ label: item.label, errors: item.errors, diagnostics: item.diagnostics })), output }));
if (scenarios[0].errors || scenarios[1].errors) process.exitCode = 1;
