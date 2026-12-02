import {verify as verifyOtp} from 'otplib';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const TWO_FA_TICKET_TTL_MS = 5 * 60 * 1000;

export async function verifyTotpCode(
  code: string,
  secret: string,
  epochSeconds?: number,
): Promise<boolean> {
  const normalized = code.trim();
  if (!/^\d{6}$/.test(normalized)) {
    return false;
  }
  try {
    const result = await verifyOtp({
      token: normalized,
      secret,
      algorithm: 'sha1',
      digits: 6,
      period: 30,
      epochTolerance: 30,
      ...(epochSeconds !== undefined ? {epoch: epochSeconds} : {}),
    });
    return result.valid === true;
  } catch {
    return false;
  }
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error('Invalid hex string');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4;
  const padded = pad === 0 ? normalized : normalized + '='.repeat(4 - pad);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function sha256(message: string): Promise<string> {
  const msgBuffer = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
  return bytesToHex(new Uint8Array(hashBuffer));
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function randomBase32(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i++) {
    // 256 is an exact multiple of 32, so modulo introduces no bias.
    out += BASE32_ALPHABET[bytes[i] % 32];
  }
  return out;
}

export function generateUserId(): string {
  return 'u' + randomBase32(10);
}

export function generateAgentId(): string {
  return 'a' + randomBase32(10);
}

/**
 * Encrypts plaintext using AES-256-GCM in chatroom-compatible format:
 * hex(12-byte iv) + ":" + hex(ciphertext + auth tag), with key = SHA-256(UTF-8(keyString)).
 */
export async function encrypt(
  text: string,
  keyString: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(text);
  const keyBuffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(keyString),
  );
  const key = await crypto.subtle.importKey(
    'raw',
    keyBuffer,
    {name: 'AES-GCM'},
    false,
    ['encrypt'],
  );
  const ciphertext = await crypto.subtle.encrypt(
    {name: 'AES-GCM', iv},
    key,
    encoded,
  );
  return `${bytesToHex(iv)}:${bytesToHex(new Uint8Array(ciphertext))}`;
}

/**
 * Decrypts chatroom-compatible AES-256-GCM ciphertext.
 */
export async function decrypt(
  text: string,
  keyString: string,
): Promise<string> {
  const parts = text.split(':');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('Invalid cipher format');
  }
  const iv = hexToBytes(parts[0]);
  if (iv.length !== 12) {
    throw new Error('Invalid IV length');
  }
  const ciphertext = hexToBytes(parts[1]);
  const keyBuffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(keyString),
  );
  const key = await crypto.subtle.importKey(
    'raw',
    keyBuffer,
    {name: 'AES-GCM'},
    false,
    ['decrypt'],
  );
  const decrypted = await crypto.subtle.decrypt(
    {name: 'AES-GCM', iv},
    key,
    ciphertext,
  );
  return new TextDecoder().decode(decrypted);
}

/**
 * Generates 10 chatroom-compatible recovery codes (xxxxx-xxxxx lowercase hex)
 * and their salted SHA-256 hashes: hex(SHA-256(code + userId + plainTotpSecret)).
 */
export async function generateRecoveryCodes(
  userId: string,
  plainTotpSecret: string,
): Promise<{codes: string[]; hashes: string[]}> {
  const codes: string[] = [];
  const hashes: string[] = [];
  const salt = userId + plainTotpSecret;
  for (let i = 0; i < 10; i++) {
    const raw = randomHex(5);
    const code = `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
    codes.push(code);
    hashes.push(await sha256(code + salt));
  }
  return {codes, hashes};
}

export async function hashRecoveryCode(
  code: string,
  userId: string,
  plainTotpSecret: string,
): Promise<string> {
  return sha256(code + userId + plainTotpSecret);
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`oolong-2fa-ticket:${secret}`),
  );
  return crypto.subtle.importKey(
    'raw',
    keyMaterial,
    {name: 'HMAC', hash: 'SHA-256'},
    false,
    ['sign', 'verify'],
  );
}

export interface TwoFactorTicketPayload {
  uid: string;
  exp: number;
}

export async function signTwoFactorTicket(
  userId: string,
  encryptionKey: string,
  now = Date.now(),
): Promise<string> {
  const payload: TwoFactorTicketPayload = {
    uid: userId,
    exp: now + TWO_FA_TICKET_TTL_MS,
  };
  const payloadB64 = toBase64Url(
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  const key = await importHmacKey(encryptionKey);
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(payloadB64),
  );
  return `${payloadB64}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifyTwoFactorTicket(
  ticket: string,
  encryptionKey: string,
  now = Date.now(),
): Promise<TwoFactorTicketPayload | null> {
  const parts = ticket.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  try {
    const key = await importHmacKey(encryptionKey);
    const sigBytes = fromBase64Url(parts[1]);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      new TextEncoder().encode(parts[0]),
    );
    if (!valid) {
      return null;
    }
    const payloadJson = new TextDecoder().decode(fromBase64Url(parts[0]));
    const parsed = JSON.parse(payloadJson) as Partial<TwoFactorTicketPayload>;
    if (
      typeof parsed.uid !== 'string' ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= now
    ) {
      return null;
    }
    return {uid: parsed.uid, exp: parsed.exp};
  } catch {
    return null;
  }
}

export async function verifyTurnstile(
  token: string,
  secretKey: string,
  ip?: string,
): Promise<boolean> {
  if (!token) {
    return false;
  }
  const formData = new FormData();
  formData.append('secret', secretKey);
  formData.append('response', token);
  if (ip) {
    formData.append('remoteip', ip);
  }
  const res = await fetch(
    'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    {
      method: 'POST',
      body: formData,
    },
  );
  if (!res.ok) {
    return false;
  }
  const data = (await res.json()) as {success?: boolean};
  return data.success === true;
}
