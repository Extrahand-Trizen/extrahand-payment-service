import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectRazorpayPaymentIdFromOrderPayments } from './razorpayOrderPaymentResolution';

const orderId = 'order_123';
const amount = 125000;

test('prefers a captured payment matching the requested order and amount', () => {
  assert.equal(
    selectRazorpayPaymentIdFromOrderPayments(
      [
        {
          id: 'pay_failed',
          order_id: orderId,
          amount,
          currency: 'INR',
          status: 'failed',
          created_at: 20,
        },
        {
          id: 'pay_captured',
          order_id: orderId,
          amount,
          currency: 'INR',
          status: 'captured',
          captured: true,
          created_at: 10,
        },
      ],
      orderId,
      amount,
    ),
    'pay_captured',
  );
});

test('rejects payments from another order, amount, or currency', () => {
  assert.equal(
    selectRazorpayPaymentIdFromOrderPayments(
      [
        null,
        { id: 'pay_other_order', order_id: 'order_other', amount, currency: 'INR' },
        { id: 'pay_other_amount', order_id: orderId, amount: amount + 1, currency: 'INR' },
        { id: 'pay_other_currency', order_id: orderId, amount, currency: 'USD' },
      ],
      orderId,
      amount,
    ),
    null,
  );
});

test('uses the most recent matching payment when none are captured', () => {
  assert.equal(
    selectRazorpayPaymentIdFromOrderPayments(
      [
        { id: 'pay_older', order_id: orderId, amount, currency: 'INR', created_at: 10 },
        { id: 'pay_newer', order_id: orderId, amount, currency: 'INR', created_at: 20 },
      ],
      orderId,
      amount,
    ),
    'pay_newer',
  );
});
