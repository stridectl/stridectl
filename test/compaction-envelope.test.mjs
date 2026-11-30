import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  encryptCompactionPayload,
  decryptCompactionPayload,
} from '../src/runtime/compaction-envelope.ts';

test('STRIDECTL-ENCRYPTED-COMPACTION-001: AES-256-GCM round-trip, unique IVs, and fail-closed tamper checks', () => {
  const key = randomBytes(32);
  const wrongKey = randomBytes(32);
  const payload = JSON.stringify({ summary: 'Phase 7 compacted state', tasks: ['#334'] });

  const env1 = encryptCompactionPayload(payload, key, { keyId: 'k1', nowIso: '2026-11-30T12:00:00.000Z' });
  const env2 = encryptCompactionPayload(payload, key, { keyId: 'k1', nowIso: '2026-11-30T12:00:00.000Z' });

  assert.notEqual(env1.ivBase64, env2.ivBase64);
  assert.equal(decryptCompactionPayload(env1, key), payload);

  // Wrong key fails closed
  assert.throws(() => decryptCompactionPayload(env1, wrongKey));

  // Tampered AAD / keyId fails closed
  assert.throws(() => decryptCompactionPayload({ ...env1, keyId: 'k2' }, key));

  // Tampered authTag fails closed
  const badTag = Buffer.from(env1.authTagBase64, 'base64');
  badTag[0] ^= 0xff;
  assert.throws(() => decryptCompactionPayload({ ...env1, authTagBase64: badTag.toString('base64') }, key));

  // Tampered ciphertext fails closed
  const badCt = Buffer.from(env1.ciphertextBase64, 'base64');
  badCt[0] ^= 0xff;
  assert.throws(() => decryptCompactionPayload({ ...env1, ciphertextBase64: badCt.toString('base64') }, key));
});
