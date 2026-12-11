// Offline packaging only. Never downloads packages, runs lifecycle hooks, or installs canvas.
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const archive = resolve(root, 'vendor/pdfjs-dist-4.10.38.tgz');
const integrity = 'sha512-/Y3fcFrXEAsMjJXeL9J8+ZG9U01LbuWaYypvDW2ycW1jL269L3js3DVBjDJ0Up9Np1uqDXsDrRihHANhZOlwdQ==';
if ('sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64') !== integrity) throw Error('PDFJS_SUPPLY_INTEGRITY_MISMATCH');
const output = resolve(root, 'dist/document-import'), pdf = resolve(output, 'pdfjs');
mkdirSync(pdf, { recursive: true });
const extracted = spawnSync('tar', ['-xzf', archive, '-C', pdf, '--strip-components=3', 'package/legacy/build/pdf.mjs', 'package/legacy/build/pdf.worker.mjs']);
if (extracted.status !== 0) throw Error('PDFJS_APPROVED_FILES_COPY_FAILED');
// License/package metadata extracted separately; only the two bounded parser runtime files are supplied.
for (const [member, name] of [['package/LICENSE', 'LICENSE'], ['package/package.json', 'package.json']]) {
  const result = spawnSync('tar', ['-xOzf', archive, member], { maxBuffer: 1024 * 1024 });
  if (result.status !== 0) throw Error('PDFJS_LICENSE_METADATA_REQUIRED');
  writeFileSync(resolve(pdf, name), result.stdout);
}
if (JSON.parse(readFileSync(resolve(pdf, 'package.json'), 'utf8')).version !== '4.10.38') throw Error('PDFJS_VERSION_MISMATCH');
for (const name of ['contract', 'convert', 'text', 'zip']) {
  const source = readFileSync(resolve(root, `src/document-import/${name}.ts`), 'utf8');
  const compiled = ts.transpileModule(source, { fileName: name + '.ts', reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, isolatedModules: true } });
  if (compiled.diagnostics?.some(d => d.category === ts.DiagnosticCategory.Error)) throw Error('PARSER_CHILD_COMPILE_FAILED');
  writeFileSync(resolve(output, name + '.js'), compiled.outputText);
}
copyFileSync(resolve(root, 'src/document-import/parser-child.mjs'), resolve(output, 'parser-child.mjs'));
const manifest = { version: 'pdfjs-dist/4.10.38', integrity, license: 'Apache-2.0', optionalCanvas: false,
  files: Object.fromEntries(['parser-child.mjs', 'contract.js', 'convert.js', 'text.js', 'zip.js', 'pdfjs/pdf.mjs', 'pdfjs/pdf.worker.mjs', 'pdfjs/LICENSE', 'pdfjs/package.json'].map(name => [name, createHash('sha256').update(readFileSync(resolve(output, name))).digest('hex')])) };
writeFileSync(resolve(output, 'supply-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
