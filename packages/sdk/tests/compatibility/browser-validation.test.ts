import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePayload, DeliveryError } from '../../src/validation.js';

test('browser validation enforces UTF-8 byte limits with delivery errors', () => {
  const payload = {
    schemaVersion: 1,
    files: [{ path: 'memory/context.md', kind: 'memory', text: '😀'.repeat(65536) }],
  };
  validatePayload(payload);
  payload.files[0].text += '\ud800';
  assert.throws(
    () => validatePayload(payload),
    (error) => error instanceof DeliveryError && error.code === 'invalid_payload',
  );
});
