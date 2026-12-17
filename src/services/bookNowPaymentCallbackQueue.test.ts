import assert from 'node:assert/strict';
import test from 'node:test';
import {
  callbackJobId,
  isConfirmedTaskServiceCaptureResult,
  reconciliationAttemptCount,
} from './bookNowPaymentCallbackQueue';

test('Task Service capture confirmation requires all immediately required lines', () => {
  const confirmed = {
    success: true,
    bookingOrderId: 'booking-1',
    paymentConfirmationStatus: 'captured',
    expectedBookingLines: 2,
    requiredTaskCount: 1,
    deferredLineCount: 1,
    materializedTaskCount: 1,
    allRequiredLinesMaterialized: true,
    taskIds: ['task_1'],
    taskLines: [{ checkoutLineIndex: 0, bookingItemId: 'item_1', taskId: 'task_1' }],
    tasks: [{ _id: 'task_1' }],
  };
  assert.equal(
    isConfirmedTaskServiceCaptureResult(confirmed, 'booking-1'),
    true,
  );
  assert.equal(
    isConfirmedTaskServiceCaptureResult({
      ...confirmed,
      success: false,
      error: 'materialization failed',
    }),
    false,
  );
  assert.equal(
    isConfirmedTaskServiceCaptureResult({ ...confirmed, bookingOrderId: 'booking-2' }, 'booking-1'),
    false,
  );
  assert.equal(
    isConfirmedTaskServiceCaptureResult({
      ...confirmed,
      allRequiredLinesMaterialized: false,
      materializedTaskCount: 0,
      taskIds: [],
      taskLines: [],
      tasks: [],
    }),
    false,
  );
  assert.equal(
    isConfirmedTaskServiceCaptureResult({
      ...confirmed,
      expectedBookingLines: 1,
      requiredTaskCount: 0,
      deferredLineCount: 1,
      materializedTaskCount: 0,
      taskIds: [],
      taskLines: [],
      tasks: [],
    }),
    true,
  );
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
