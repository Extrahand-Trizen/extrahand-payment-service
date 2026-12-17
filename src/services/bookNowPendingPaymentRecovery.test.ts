import assert from 'node:assert/strict';
import test from 'node:test';
import { pendingBookNowPaymentCreatedAtRange } from './bookNowPendingPaymentRecovery';

test('pending payment recovery excludes records created before 4:21 PM IST on December 17, 2026', () => {
  const now = new Date('2026-12-17T16:23:00+05:30');
  const range = pendingBookNowPaymentCreatedAtRange(now);

  assert.equal(range.gte.toISOString(), '2026-12-17T10:51:00.000Z');
  assert.equal(range.lte.toISOString(), '2026-12-17T10:52:00.000Z');
});
