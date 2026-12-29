const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP = 30;

export function toBase32(bytes: Uint8Array): string {
  const bits = Array.from(bytes, (b) => b.toString(2).padStart(8, '0')).join('');
  return (bits.match(/.{1,5}/g) ?? []).map((x) => ALPHABET[parseInt(x.padEnd(5, '0'), 2)]).join('');
}

function fromBase32(text: string): Uint8Array {
  const bits = Array.from(text, (c) => ALPHABET.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Uint8Array.from((bits.match(/.{8}/g) ?? []).map((x) => parseInt(x, 2)));
}

const turn = (x: number, n: number) => (x << n) | (x >>> (32 - n));

function sha1(data: Uint8Array): Uint8Array {
  const size = Math.ceil((data.length + 9) / 64) * 64;
  const block = new Uint8Array(size);
  block.set(data);
  block[data.length] = 0x80;
  const view = new DataView(block.buffer);
  view.setUint32(size - 4, data.length * 8);
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  for (let at = 0; at < size; at += 64) {
    const w = Array.from({ length: 16 }, (_, i) => view.getUint32(at + i * 4) | 0);
    for (let i = 16; i < 80; i += 1) w.push(turn(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1));
    let [a, b, c, d, e] = h as [number, number, number, number, number];
    for (let i = 0; i < 80; i += 1) {
      const [f, k] = i < 20 ? [(b & c) | (~b & d), 0x5a827999] : i < 40 ? [b ^ c ^ d, 0x6ed9eba1] : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc] : [b ^ c ^ d, 0xca62c1d6];
      const next = (turn(a, 5) + f + e + k + w[i]!) | 0;
      [e, d, c, b, a] = [d, c, turn(b, 30), a, next];
    }
    [a, b, c, d, e].forEach((x, i) => { h[i] = (h[i]! + x) | 0; });
  }
  const out = new DataView(new ArrayBuffer(20));
  h.forEach((x, i) => out.setInt32(i * 4, x));
  return new Uint8Array(out.buffer);
}

function hmac(key: Uint8Array, data: Uint8Array): Uint8Array {
  const pad = new Uint8Array(64);
  pad.set(key.length > 64 ? sha1(key) : key);
  const inner = sha1(Uint8Array.from([...pad.map((x) => x ^ 0x36), ...data]));
  return sha1(Uint8Array.from([...pad.map((x) => x ^ 0x5c), ...inner]));
}

const stepAt = (at: number) => Math.floor(at / 1000 / STEP);

function codeOf(secret: string, step: number): string {
  const data = new DataView(new ArrayBuffer(8));
  data.setUint32(0, Math.floor(step / 2 ** 32));
  data.setUint32(4, step >>> 0);
  const hash = hmac(fromBase32(secret), new Uint8Array(data.buffer));
  const at = hash[19]! & 15;
  const value = ((hash[at]! & 0x7f) << 24) | (hash[at + 1]! << 16) | (hash[at + 2]! << 8) | hash[at + 3]!;
  return String(value % 1_000_000).padStart(6, '0');
}

export const codeNow = (secret: string, at = Date.now()) => codeOf(secret, stepAt(at));

export function matchStep(secret: string, code: string, lastStep: number, at = Date.now()): number | null {
  const now = stepAt(at);
  const found = [now, now - 1, now + 1].find((step) => step > lastStep && codeOf(secret, step) === code);
  return found ?? null;
}

export const otpLink = (secret: string, issuer: string, account: string) => `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}`;
