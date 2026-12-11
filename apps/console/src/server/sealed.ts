import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

type Secrets = Record<string, string | undefined>;

// One key per purpose, so a value sealed for one cookie never opens as another.
function key(env: Secrets, purpose: string) {
  return createHash('sha256')
    .update(`${purpose}:${env.CONSOLE_SERVICE_TOKEN || ''}`)
    .digest();
}

/** Encrypts and authenticates a JSON value with AES-256-GCM for a browser cookie. */
export function seal(env: Secrets, purpose: string, value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(env, purpose), iv, { authTagLength: 16 });
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** Returns the sealed value, or null when it is absent, altered, or sealed for another purpose or key. */
export function unseal(env: Secrets, purpose: string, sealed?: string): unknown {
  try {
    if (!sealed || !env.CONSOLE_SERVICE_TOKEN) return null;
    const bytes = Buffer.from(sealed, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key(env, purpose), bytes.subarray(0, 12), {
      authTagLength: 16,
    });
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(),
    );
  } catch {
    return null;
  }
}
