// Generates the keypair for the write-only training log.
//   PUBLIC  -> set as the CODA_TRAIN_PUBKEY secret on the Worker (it can only encrypt with this)
//   PRIVATE -> keep offline with the training pipeline. Anyone holding it can read every training record.
const kp = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
const b64 = (b) => Buffer.from(b).toString('base64');
const out = { publicKey: b64(await crypto.subtle.exportKey('spki', kp.publicKey)), privateKey: b64(await crypto.subtle.exportKey('pkcs8', kp.privateKey)) };
if (process.argv.includes('--json')) console.log(JSON.stringify(out));
else console.log(`CODA_TRAIN_PUBKEY (put on the Worker):\n${out.publicKey}\n\nPRIVATE KEY (keep offline, never commit):\n${out.privateKey}\n`);
