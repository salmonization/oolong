import {generate} from 'otplib';
import {describe, expect, it} from 'vitest';
import {
  decrypt,
  encrypt,
  generateRecoveryCodes,
  hashRecoveryCode,
  sha256,
  signTwoFactorTicket,
  verifyTotpCode,
  verifyTwoFactorTicket,
} from '../src/crypto';

/**
 * Independently encrypts plaintext in exact chatroom format (DESIGN.md §6.4):
 * hex(12-byte iv) + ":" + hex(AES-256-GCM(SHA-256(key), iv, plaintext))
 */
async function chatroomEncrypt(
  plaintext: string,
  encryptionKey: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const keyHash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(encryptionKey),
  );
  const key = await crypto.subtle.importKey(
    'raw',
    keyHash,
    {name: 'AES-GCM'},
    false,
    ['encrypt'],
  );
  const cipher = await crypto.subtle.encrypt(
    {name: 'AES-GCM', iv},
    key,
    new TextEncoder().encode(plaintext),
  );
  const toHex = (arr: Uint8Array) =>
    Array.from(arr)
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  return `${toHex(iv)}:${toHex(new Uint8Array(cipher))}`;
}

describe('crypto compatibility with chatroom (§6.4)', () => {
  it('decrypts chatroom-format AES-256-GCM TOTP secret and rejects wrong key', async () => {
    const key = 'migrated-chatroom-encryption-key';
    const totpSecret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const chatroomCiphertext = await chatroomEncrypt(totpSecret, key);

    expect(chatroomCiphertext).toMatch(/^[0-9a-f]{24}:[0-9a-f]+$/);
    expect(await decrypt(chatroomCiphertext, key)).toBe(totpSecret);

    // Round-trip our own encrypt -> decrypt
    const ownCiphertext = await encrypt(totpSecret, key);
    expect(ownCiphertext).toMatch(/^[0-9a-f]{24}:[0-9a-f]+$/);
    expect(await decrypt(ownCiphertext, key)).toBe(totpSecret);

    // Wrong key or malformed ciphertext must fail
    await expect(decrypt(chatroomCiphertext, 'wrong-key')).rejects.toThrow();
    await expect(decrypt('not-a-valid-cipher', key)).rejects.toThrow();
    await expect(decrypt('abcd:1234', key)).rejects.toThrow();
  });

  it('matches chatroom recovery code format and SHA-256(code + id + secret)', async () => {
    const userId = '02001';
    const plainSecret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const {codes, hashes} = await generateRecoveryCodes(userId, plainSecret);

    expect(codes).toHaveLength(10);
    expect(hashes).toHaveLength(10);

    for (let i = 0; i < 10; i++) {
      expect(codes[i]).toMatch(/^[0-9a-f]{5}-[0-9a-f]{5}$/);
      const expectedHash = await sha256(codes[i] + userId + plainSecret);
      expect(hashes[i]).toBe(expectedHash);
      expect(await hashRecoveryCode(codes[i], userId, plainSecret)).toBe(
        expectedHash,
      );
    }
  });

  it('verifies TOTP codes within ±1 step (30s) and rejects ±2 steps', async () => {
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const baseEpoch = 1700000100; // aligned to 30s boundary (1700000100 % 30 === 0)

    const tokenAt = (epoch: number) =>
      generate({
        secret,
        algorithm: 'sha1',
        digits: 6,
        period: 30,
        epoch,
      });

    const prev1 = await tokenAt(baseEpoch - 30);
    const curr = await tokenAt(baseEpoch);
    const next1 = await tokenAt(baseEpoch + 30);
    const prev2 = await tokenAt(baseEpoch - 60);
    const next2 = await tokenAt(baseEpoch + 60);

    expect(await verifyTotpCode(prev1, secret, baseEpoch)).toBe(true);
    expect(await verifyTotpCode(curr, secret, baseEpoch)).toBe(true);
    expect(await verifyTotpCode(next1, secret, baseEpoch)).toBe(true);
    expect(await verifyTotpCode(prev2, secret, baseEpoch)).toBe(false);
    expect(await verifyTotpCode(next2, secret, baseEpoch)).toBe(false);
    expect(await verifyTotpCode('abc123', secret, baseEpoch)).toBe(false);
  });

  it('signs and verifies 2FA HMAC tickets and rejects tampered or expired ones', async () => {
    const key = 'test-key';
    const now = 1_700_000_000_000;
    const ticket = await signTwoFactorTicket('u0123456789', key, now);

    const verified = await verifyTwoFactorTicket(ticket, key, now + 60_000);
    expect(verified?.uid).toBe('u0123456789');

    // Expired after 5 minutes
    expect(
      await verifyTwoFactorTicket(ticket, key, now + 5 * 60 * 1000 + 1),
    ).toBeNull();

    // Tampered signature
    const [payload, sig] = ticket.split('.');
    const flipped = `${payload}.${sig.slice(0, -1)}${sig.endsWith('a') ? 'b' : 'a'}`;
    expect(await verifyTwoFactorTicket(flipped, key, now + 1000)).toBeNull();

    // Wrong key
    expect(
      await verifyTwoFactorTicket(ticket, 'other-key', now + 1000),
    ).toBeNull();
  });
});
