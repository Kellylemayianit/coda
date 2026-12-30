/**
 * Write-only training log. The Worker holds only a PUBLIC key, so it can encrypt records
 * but cannot read them back. Only whoever holds the private key (the training pipeline) can decrypt.
 * Hybrid scheme: a fresh AES-256-GCM key per record, wrapped with RSA-OAEP (SHA-256).
 * Deleting a project's records, or retiring a key, makes the ciphertext unreadable ("crypto-shredding").
 */
const b64 = (buf: ArrayBuffer | Uint8Array) => {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; const step = 0x8000;
  for (let i = 0; i < u.length; i += step) s += String.fromCharCode(...u.subarray(i, i + step));
  return btoa(s);
};
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export interface Sealed { v: 1; alg: 'RSA-OAEP-256+A256GCM'; kid: string; ek: string; iv: string; ct: string }

export async function sealRecord(publicKeySpkiB64: string, record: unknown, kid = 'k1'): Promise<Sealed> {
  const pub = await crypto.subtle.importKey('spki', unb64(publicKeySpkiB64), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, dek, new TextEncoder().encode(JSON.stringify(record)));
  const ek = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, await crypto.subtle.exportKey('raw', dek));
  return { v: 1, alg: 'RSA-OAEP-256+A256GCM', kid, ek: b64(ek), iv: b64(iv), ct: b64(ct) };
}

/** Used by the offline training pipeline (and tests). Never imported by the Worker. */
export async function openRecord(privateKeyPkcs8B64: string, sealed: Sealed): Promise<unknown> {
  const priv = await crypto.subtle.importKey('pkcs8', unb64(privateKeyPkcs8B64), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']);
  const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, priv, unb64(sealed.ek));
  const dek = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) }, dek, unb64(sealed.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}

export async function generateKeypair(): Promise<{ publicKey: string; privateKey: string }> {
  const kp = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
  return { publicKey: b64(await crypto.subtle.exportKey('spki', kp.publicKey)), privateKey: b64(await crypto.subtle.exportKey('pkcs8', kp.privateKey)) };
}
