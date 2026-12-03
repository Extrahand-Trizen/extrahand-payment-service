import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getOperationsBookingEscrowLinkError,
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

test('allows a captured escrow already scoped to a task in this booking', () => {
  assert.equal(getOperationsBookingEscrowLinkError(request), null);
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
