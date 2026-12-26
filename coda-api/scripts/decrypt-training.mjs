// Offline decryption for the training pipeline.
//   node scripts/decrypt-training.mjs <export.json> <private-key-file>
// export.json is the response of GET /api/projects/:id/training-export
import { readFileSync } from 'node:fs';
const [file, keyFile] = process.argv.slice(2);
if (!file || !keyFile) { console.error('usage: node decrypt-training.mjs <export.json> <private-key-file>'); process.exit(1); }
const un = (s) => Uint8Array.from(Buffer.from(s, 'base64'));
const priv = await crypto.subtle.importKey('pkcs8', un(readFileSync(keyFile, 'utf8').trim()), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']);
for (const r of JSON.parse(readFileSync(file, 'utf8')).records) {
  const s = r.sealed;
  const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, priv, un(s.ek));
  const dek = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: un(s.iv) }, dek, un(s.ct));
  console.log(JSON.stringify({ id: r.id, ts: r.ts, record: JSON.parse(new TextDecoder().decode(pt)) }));
}
