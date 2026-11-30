import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface EncryptedCompactionEnvelope {
  schemaVersion: 'stridectl-compaction/v1';
  algorithm: 'aes-256-gcm';
  keyId: string;
  createdAt: string;
  ivBase64: string;
  authTagBase64: string;
  ciphertextBase64: string;
}

function buildAad(header: Omit<EncryptedCompactionEnvelope, 'ivBase64' | 'authTagBase64' | 'ciphertextBase64'>): Buffer {
  return Buffer.from(
    JSON.stringify({
      schemaVersion: header.schemaVersion,
      algorithm: header.algorithm,
      keyId: header.keyId,
      createdAt: header.createdAt,
    }),
    'utf8',
  );
}

function assertValidKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.byteLength !== 32) {
    throw new RangeError('AES-256-GCM requires a 32-byte Buffer key');
  }
}

export function encryptCompactionPayload(
  plaintext: string,
  key: Buffer,
  options: { keyId?: string; nowIso?: string } = {},
): EncryptedCompactionEnvelope {
  assertValidKey(key);
  const keyId = options.keyId ?? 'default';
  const createdAt = options.nowIso ?? new Date().toISOString();
  const iv = randomBytes(12);
  const header = {
    schemaVersion: 'stridectl-compaction/v1' as const,
    algorithm: 'aes-256-gcm' as const,
    keyId,
    createdAt,
  };
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(buildAad(header));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ...header,
    ivBase64: iv.toString('base64'),
    authTagBase64: authTag.toString('base64'),
    ciphertextBase64: encrypted.toString('base64'),
  };
}

export function decryptCompactionPayload(
  envelope: EncryptedCompactionEnvelope,
  key: Buffer,
): string {
  assertValidKey(key);
  if (
    !envelope ||
    envelope.schemaVersion !== 'stridectl-compaction/v1' ||
    envelope.algorithm !== 'aes-256-gcm' ||
    typeof envelope.keyId !== 'string' ||
    typeof envelope.createdAt !== 'string'
  ) {
    throw new Error('ERR_INVALID_COMPACTION_ENVELOPE');
  }
  const iv = Buffer.from(envelope.ivBase64, 'base64');
  const authTag = Buffer.from(envelope.authTagBase64, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertextBase64, 'base64');
  if (iv.byteLength !== 12 || authTag.byteLength !== 16) {
    throw new Error('ERR_INVALID_COMPACTION_ENVELOPE');
  }

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(
    buildAad({
      schemaVersion: envelope.schemaVersion,
      algorithm: envelope.algorithm,
      keyId: envelope.keyId,
      createdAt: envelope.createdAt,
    }),
  );
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}
