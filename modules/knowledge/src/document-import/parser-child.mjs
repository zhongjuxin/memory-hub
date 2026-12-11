// Separate process: no credentials, no disk writes, no network or model/OCR calls.
import { existsSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
const deny = () => { throw Error('PARSER_NETWORK_DISABLED'); };
globalThis.fetch = deny; net.connect = deny; net.createConnection = deny; net.Socket.prototype.connect = deny;
tls.connect = deny; http.request = deny; http.get = deny; https.request = deny; https.get = deny;
const moduleUrl = new URL(existsSync(new URL('./convert.js', import.meta.url)) ? './convert.js' : './convert.ts', import.meta.url);
const {convertDocument} = await import(moduleUrl.href);
process.once('message', async ({bytes, format, pdfModulePath}) => {
  try { const result = await convertDocument(Buffer.from(bytes, 'base64'), format, pdfModulePath, true);
    process.send({ok:true, result}, () => process.exit(0));
  } catch (e) { process.send({ok:false, code: e.code ?? (/password/i.test(e.message) ? 'PDF_ENCRYPTED_REJECTED' : 'DOCUMENT_MALFORMED'), status:e.status ?? 422}, () => process.exit(0)); }
});
