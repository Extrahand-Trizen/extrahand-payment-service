import assert from 'node:assert/strict';
import test from 'node:test';
import {
  callbackJobId,
  isConfirmedTaskServiceCaptureResult,
  reconciliationAttemptCount,
} from './bookNowPaymentCallbackQueue';

test('Task Service capture confirmation requires success and materialized tasks', () => {
  assert.equal(
    isConfirmedTaskServiceCaptureResult({
      success: true,
      tasks: [{ _id: 'task_1' }],
    }),
    true,
  );
  assert.equal(
    isConfirmedTaskServiceCaptureResult({
      success: false,
      tasks: [{ _id: 'task_1' }],
      error: 'materialization failed',
    }),
    false,
  );
  assert.equal(
    isConfirmedTaskServiceCaptureResult({
      success: true,
      tasks: [],
    }),
    false,
  );
  assert.equal(isConfirmedTaskServiceCaptureResult({ success: true }), false);
});

test('callback job ID is deterministic for duplicate capture and reconciliation', () => {
  assert.equal(
    callbackJobId('escrow_123'),
    callbackJobId('escrow_123'),
  );
  assert.equal(
    callbackJobId('escrow_123'),
    'book_now_payment_captured_escrow_123',
  );
  assert.notEqual(callbackJobId('escrow_123'), callbackJobId('escrow_456'));
});

test('reconciliation retry count is bounded and safely parsed', () => {
  assert.equal(reconciliationAttemptCount(null), 0);
  assert.equal(reconciliationAttemptCount({ reconciliationAttemptCount: -1 }), 0);
  assert.equal(reconciliationAttemptCount({ reconciliationAttemptCount: 2 }), 2);
});
