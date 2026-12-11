import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const original = path.join(root, 'src/gateway/generated/schemas.ts');
const consumer = path.join(root, 'src/gateway/v2-schemas.ts');
const typesPath = path.join(root, 'src/gateway/generated/types.ts');
const output = path.join(root, 'src/gateway/generated/runtime-schemas.ts');
const manifestPath = path.join(root, 'src/gateway/generated/runtime-schemas.provenance.json');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const source = fs.readFileSync(original, 'utf8');
const consumerText = fs.readFileSync(consumer, 'utf8');
const sf = ts.createSourceFile(original, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const cf = ts.createSourceFile(consumer, consumerText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
if (sf.parseDiagnostics.length || cf.parseDiagnostics.length) throw new Error('Schema inputs have parse errors');
const seeds = new Set();
for (const statement of cf.statements) {
  if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) || !statement.moduleSpecifier ||
      !ts.isStringLiteral(statement.moduleSpecifier) || !/\/generated\/(?:runtime-)?schemas\.js$/.test(statement.moduleSpecifier.text)) continue;
  const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : statement.exportClause;
  if (!bindings || !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) throw new Error('Only explicit named schema imports are supported');
  for (const element of bindings.elements) seeds.add((element.propertyName ?? element.name).text);
}
if (!seeds.size) throw new Error('No actual runtime schema imports found');
const symbols = new Map();
const imports = [];
for (const statement of sf.statements) {
  if (ts.isImportDeclaration(statement)) { imports.push(statement); continue; }
  if (!ts.isVariableStatement(statement)) throw new Error('Unexpected generated statement kind');
  for (const declaration of statement.declarationList.declarations) {
    if (!ts.isIdentifier(declaration.name) || symbols.has(declaration.name.text)) throw new Error('Ambiguous generated declaration');
    symbols.set(declaration.name.text, statement);
  }
}
const chosen = new Set(), pending = [...seeds];
while (pending.length) {
  const name = pending.pop(); const statement = symbols.get(name);
  if (!statement) throw new Error(`Missing authoritative generated declaration: ${name}`);
  if (chosen.has(statement)) continue;
  chosen.add(statement);
  const visit = node => {
    if (ts.isIdentifier(node) && symbols.has(node.text) && !chosen.has(symbols.get(node.text))) pending.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(statement);
}
const statements = sf.statements.filter(s => chosen.has(s));
const text = '// Mechanically extracted authoritative generated runtime dependency closure.\n' +
  '// Do not edit. Run node scripts/extract-runtime-schemas.mjs; --check rejects stale inputs.\n' +
  [...imports, ...statements].map(s => source.slice(s.getFullStart(), s.end)).join('\n') + '\n';
// The extracted module must typecheck in isolation; an unresolved value/type is
// not replaced, cast to any, ignored, or guessed from another contract.
const options = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  strictNullChecks: true, skipLibCheck: true, noEmit: true, types: ['node'], typeRoots: [root + '/node_modules/@types'] };
const host = ts.createCompilerHost(options); const read = host.readFile.bind(host), exists = host.fileExists.bind(host);
host.readFile = file => path.resolve(file) === output ? text : read(file);
host.fileExists = file => path.resolve(file) === output || exists(file);
const program = ts.createProgram([output], options, host);
const errors = ts.getPreEmitDiagnostics(program);
if (errors.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, { getCanonicalFileName: f => f, getCurrentDirectory: () => root, getNewLine: () => '\n' }));
const manifest = { schemaVersion: 1, kind: 'MECHANICAL_RUNTIME_SCHEMA_CLOSURE_NOT_SPEC_REGENERATION',
  original: 'src/gateway/generated/schemas.ts', originalSha256: hash(source),
  typesSha256: hash(fs.readFileSync(typesPath)), consumerSha256: hash(consumerText),
  scriptSha256: hash(fs.readFileSync(fileURLToPath(import.meta.url))), typescriptVersion: ts.version,
  seeds: [...seeds].sort(), declarations: statements.flatMap(s => [...s.declarationList.declarations].map(d => d.name.text)),
  outputSha256: hash(text), originalGeneratedDiagnosticsRemainBlocked: true };
const json = JSON.stringify(manifest, null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (!fs.existsSync(output) || fs.readFileSync(output, 'utf8') !== text || !fs.existsSync(manifestPath) || fs.readFileSync(manifestPath, 'utf8') !== json) throw new Error('STALE_RUNTIME_SCHEMAS: run deterministic extraction and review changed inputs');
} else {
  fs.writeFileSync(output, text); fs.writeFileSync(manifestPath, json);
}
console.log(JSON.stringify({ mode: process.argv.includes('--check') ? 'check' : 'write', seeds: seeds.size, declarations: statements.length, outputSha256: manifest.outputSha256 }));
