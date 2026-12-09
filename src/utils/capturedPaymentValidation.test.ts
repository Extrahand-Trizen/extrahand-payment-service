import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCapturedRazorpayPayment } from './capturedPaymentValidation';

const validPayment = {
  id: 'pay_123',
  order_id: 'order_123',
  amount: 125000,
  currency: 'INR',
  status: 'captured',
  captured: true,
  amount_refunded: 0,
};
const validOrder = {
  id: 'order_123',
  amount: 125000,
  currency: 'INR',
};

test('valid captured payment passes order, amount and currency validation', () => {
  const result = validateCapturedRazorpayPayment({
    payment: validPayment,
    order: validOrder,
    expectedPaymentId: 'pay_123',
    expectedOrderId: 'order_123',
    escrowAmountInPaise: 125000,
  });
  assert.equal(result.success, true);
});

test('wrong Razorpay order ID is rejected', () => {
  const result = validateCapturedRazorpayPayment({
    payment: { ...validPayment, order_id: 'order_wrong' },
    order: validOrder,
    expectedPaymentId: 'pay_123',
    expectedOrderId: 'order_123',
  });
  assert.equal(result.success, false);
  if (!result.success) assert.match(result.error, /different order/);
});

test('amount mismatch is rejected', () => {
  const result = validateCapturedRazorpayPayment({
    payment: { ...validPayment, amount: 125001 },
    order: validOrder,
    expectedPaymentId: 'pay_123',
    expectedOrderId: 'order_123',
  });
  assert.equal(result.success, false);
  if (!result.success) assert.match(result.error, /does not match the order/);
});

test('currency mismatch is rejected', () => {
  const result = validateCapturedRazorpayPayment({
    payment: { ...validPayment, currency: 'USD' },
    order: validOrder,
    expectedPaymentId: 'pay_123',
    expectedOrderId: 'order_123',
  });
  assert.equal(result.success, false);
  if (!result.success) assert.match(result.error, /currency mismatch/);
});

test('authorized payment is not treated as captured', () => {
  const result = validateCapturedRazorpayPayment({
    payment: { ...validPayment, status: 'authorized', captured: false },
    order: validOrder,
    expectedPaymentId: 'pay_123',
    expectedOrderId: 'order_123',
  });
  assert.equal(result.success, false);
  if (!result.success) assert.match(result.error, /not genuinely captured/);
});

test('escrow amount mismatch is rejected', () => {
  const result = validateCapturedRazorpayPayment({
    payment: validPayment,
    order: validOrder,
    expectedPaymentId: 'pay_123',
    expectedOrderId: 'order_123',
    escrowAmountInPaise: 124999,
  });
  assert.equal(result.success, false);
  if (!result.success) assert.match(result.error, /escrow/);
});
