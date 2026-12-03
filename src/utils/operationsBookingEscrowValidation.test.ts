import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getOperationsBookingEscrowLinkError,
  getOperationsBookingPendingEscrowReassignmentError,
  isReusableOperationsBookingEscrow,
  isReassignablePendingOperationsTransaction,
  isReusableOperationsBookingTransaction,
  type OperationsBookingEscrowForLink,
  type OperationsBookingTransactionForLink,
} from './operationsBookingEscrowValidation';

const escrow: OperationsBookingEscrowForLink = {
  posterUid: 'customer-1',
  paymentStatus: 'captured',
  status: 'held',
  refundedAt: null,
  currency: 'INR',
  amountInPaise: 125000,
  razorpayOrderId: 'order-1',
  razorpayPaymentId: 'pay_123',
  refundedAmountInPaise: 0,
  bookingOrderId: null,
  taskId: 'task-1',
};

const request = {
  escrow,
  posterUid: 'customer-1',
  amountInPaise: 125000,
  bookingOrderId: 'booking-1',
  allowedTaskIds: ['task-1'],
};

const transaction: OperationsBookingTransactionForLink = {
  userId: 'customer-1',
  taskId: 'task-1',
  razorpayOrderId: 'order-1',
  razorpayPaymentId: 'pay_123',
  amount: 1250,
  status: 'captured',
};

const reusableTransactionRequest: Parameters<
  typeof isReusableOperationsBookingTransaction
>[0] = {
  transaction,
  posterUid: 'customer-1',
  amount: 1250,
  orderId: 'order-1',
  paymentId: 'pay_123',
  allowedTaskIds: ['task-1'],
};

test('allows reusing a captured transaction only when it matches this booking payment', () => {
  assert.equal(isReusableOperationsBookingTransaction(reusableTransactionRequest), true);
  assert.equal(
    isReusableOperationsBookingTransaction({
      ...reusableTransactionRequest,
      transaction: { ...transaction, amount: 1500 },
      amount: undefined,
    }),
    true,
  );
});

test('rejects transactions belonging to a different customer, payment, amount, or task', () => {
  const invalidRequests: Parameters<typeof isReusableOperationsBookingTransaction>[0][] = [
    { ...reusableTransactionRequest, posterUid: 'customer-2' },
    { ...reusableTransactionRequest, amount: 1251 },
    { ...reusableTransactionRequest, orderId: 'order-2' },
    { ...reusableTransactionRequest, paymentId: 'pay_other' },
    { ...reusableTransactionRequest, allowedTaskIds: ['task-other'] },
    {
      ...reusableTransactionRequest,
      transaction: { ...transaction, status: 'failed' },
    },
  ];
  for (const invalidRequest of invalidRequests) {
    assert.equal(isReusableOperationsBookingTransaction(invalidRequest), false);
  }
});

test('allows only the pending task placeholder for this booking', () => {
  assert.equal(
    isReusableOperationsBookingTransaction({
      ...reusableTransactionRequest,
      transaction: {
        ...transaction,
        taskId: 'booknow-pending-booking-1',
      },
      allowedTaskIds: ['booknow-pending-booking-1'],
    }),
    true,
  );
  assert.equal(
    isReusableOperationsBookingTransaction({
      ...reusableTransactionRequest,
      transaction: {
        ...transaction,
        taskId: 'booknow-pending-booking-2',
      },
      allowedTaskIds: ['booknow-pending-booking-1'],
    }),
    false,
  );
});

test('allows a captured escrow already scoped to a task in this booking', () => {
  assert.equal(getOperationsBookingEscrowLinkError(request), null);
});

test('allows reusing a captured escrow only for the same payment and booking', () => {
  assert.equal(
    isReusableOperationsBookingEscrow({
      ...request,
      orderId: 'order-1',
      paymentId: 'pay_123',
    }),
    true,
  );
  assert.equal(
    isReusableOperationsBookingEscrow({
      ...request,
      orderId: 'order-other',
      paymentId: 'pay_123',
    }),
    false,
  );
  assert.equal(
    isReusableOperationsBookingEscrow({
      ...request,
      orderId: 'order-1',
      paymentId: 'pay_other',
    }),
    false,
  );
  assert.equal(
    isReusableOperationsBookingEscrow({
      ...request,
      escrow: { ...escrow, amountInPaise: 150000 },
      amountInPaise: undefined,
      orderId: 'order-1',
      paymentId: 'pay_123',
    }),
    true,
  );
  assert.equal(
    isReusableOperationsBookingEscrow({
      ...request,
      escrow: { ...escrow, bookingOrderId: 'booking-other' },
      orderId: 'order-1',
      paymentId: 'pay_123',
    }),
    false,
  );
});

test('rejects escrows that do not match customer, amount, or booking ownership', () => {
  assert.match(
    getOperationsBookingEscrowLinkError({
      ...request,
      posterUid: 'customer-2',
    }) || '',
    /customer/,
  );
  assert.match(
    getOperationsBookingEscrowLinkError({
      ...request,
      amountInPaise: 125001,
    }) || '',
    /amount/,
  );
  assert.match(
    getOperationsBookingEscrowLinkError({
      ...request,
      escrow: { ...escrow, bookingOrderId: 'booking-2' },
    }) || '',
    /another booking/,
  );
});

test('rejects refunded or task-bound escrows', () => {
  assert.match(
    getOperationsBookingEscrowLinkError({
      ...request,
      escrow: { ...escrow, refundedAmountInPaise: 1 },
    }) || '',
    /Refunded/,
  );
  assert.match(
    getOperationsBookingEscrowLinkError({
      ...request,
      escrow: { ...escrow, taskId: 'task-from-another-booking' },
    }) || '',
    /another task/,
  );
});

test('allows reassignment for matching pending, unrefunded escrow ownership without amount matching', () => {
  const pendingEscrow = {
    ...escrow,
    amountInPaise: 150000,
    paymentStatus: 'pending',
    status: 'pending',
    bookingOrderId: 'old-booking',
    taskId: 'task-1',
  };
  assert.equal(
    getOperationsBookingPendingEscrowReassignmentError({
      escrow: pendingEscrow,
      posterUid: 'customer-1',
      bookingOrderId: 'new-booking',
      allowedTaskIds: ['task-1'],
    }),
    null,
  );
  assert.match(
    getOperationsBookingPendingEscrowReassignmentError({
      escrow: { ...pendingEscrow, posterUid: 'customer-2' },
      posterUid: 'customer-1',
      bookingOrderId: 'new-booking',
      allowedTaskIds: ['task-1'],
    }) || '',
    /customer/,
  );
  assert.match(
    getOperationsBookingPendingEscrowReassignmentError({
      escrow: { ...pendingEscrow, status: 'held', paymentStatus: 'captured' },
      posterUid: 'customer-1',
      bookingOrderId: 'new-booking',
      allowedTaskIds: ['task-1'],
    }) || '',
    /pending/,
  );
  assert.match(
    getOperationsBookingPendingEscrowReassignmentError({
      escrow: { ...pendingEscrow, refundedAmountInPaise: 1 },
      posterUid: 'customer-1',
      bookingOrderId: 'new-booking',
      allowedTaskIds: ['task-1'],
    }) || '',
    /Refunded/,
  );
  assert.match(
    getOperationsBookingPendingEscrowReassignmentError({
      escrow: { ...pendingEscrow, taskId: 'task-other' },
      posterUid: 'customer-1',
      bookingOrderId: 'new-booking',
      allowedTaskIds: ['task-1'],
    }) || '',
    /different task/,
  );
  assert.equal(
    getOperationsBookingPendingEscrowReassignmentError({
      escrow: {
        ...pendingEscrow,
        bookingOrderId: 'new-booking',
        taskId: 'booknow-pending-new-booking',
      },
      posterUid: 'customer-1',
      bookingOrderId: 'new-booking',
      allowedTaskIds: ['task-1'],
    }),
    null,
  );
  assert.equal(
    getOperationsBookingPendingEscrowReassignmentError({
      escrow: {
        ...pendingEscrow,
        taskId: 'booknow-pending-old-booking',
        razorpayPaymentId: null,
        associatedTaskIds: ['task-1'],
      },
      posterUid: 'customer-1',
      bookingOrderId: 'new-booking',
      allowedTaskIds: ['task-1'],
    }),
    null,
  );
});

test('allows moving only a matching unprocessed transaction with the pending escrow', () => {
  assert.equal(
    isReassignablePendingOperationsTransaction({
      transaction: { ...transaction, status: 'created' },
      posterUid: 'customer-1',
      amount: 1250,
      orderId: 'order-1',
      paymentId: 'pay_123',
    }),
    true,
  );
  assert.equal(
    isReassignablePendingOperationsTransaction({
      transaction: { ...transaction, status: 'captured' },
      posterUid: 'customer-1',
      amount: 1250,
      orderId: 'order-1',
      paymentId: 'pay_123',
    }),
    false,
  );
  assert.equal(
    isReassignablePendingOperationsTransaction({
      transaction: { ...transaction, userId: 'customer-2', status: 'created' },
      posterUid: 'customer-1',
      amount: 1250,
      orderId: 'order-1',
      paymentId: 'pay_123',
    }),
    false,
  );
});
