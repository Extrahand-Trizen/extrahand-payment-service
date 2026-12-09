export type CapturedPaymentValidationResult =
  | { success: true; payment: Record<string, unknown>; order: Record<string, unknown> }
  | { success: false; error: string };

export function validateCapturedRazorpayPayment(params: {
  payment: unknown;
  order: unknown;
  expectedPaymentId: string;
  expectedOrderId: string;
  escrowAmountInPaise?: number;
}): CapturedPaymentValidationResult {
  if (!params.payment || typeof params.payment !== 'object') {
    return { success: false, error: 'Razorpay payment entity is missing' };
  }
  if (!params.order || typeof params.order !== 'object') {
    return { success: false, error: 'Razorpay order entity is missing' };
  }

  const payment = params.payment as Record<string, unknown>;
  const order = params.order as Record<string, unknown>;
  const paymentId = String(payment.id || '').trim();
  const paymentOrderId = String(payment.order_id || '').trim();
  const orderId = String(order.id || '').trim();
  const status = String(payment.status || '').toLowerCase();
  const currency = String(payment.currency || '').toUpperCase();
  const amount = Number(payment.amount);
  const refundedAmount = Number(payment.amount_refunded || 0);
  const orderAmount = Number(order.amount);
  const orderCurrency = String(order.currency || '').toUpperCase();

  if (!paymentId || paymentId !== params.expectedPaymentId) {
    return { success: false, error: 'Razorpay payment ID does not match the webhook' };
  }
  if (!paymentOrderId || paymentOrderId !== params.expectedOrderId) {
    return { success: false, error: 'Razorpay payment belongs to a different order' };
  }
  if (!orderId || orderId !== params.expectedOrderId) {
    return { success: false, error: 'Razorpay order ID does not match the webhook' };
  }
  if (status !== 'captured' || payment.captured !== true) {
    return { success: false, error: 'Razorpay payment is not genuinely captured' };
  }
  if (currency !== 'INR' || orderCurrency !== 'INR') {
    return { success: false, error: 'Razorpay payment currency mismatch' };
  }
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return { success: false, error: 'Razorpay payment amount is invalid' };
  }
  if (!Number.isSafeInteger(orderAmount) || orderAmount <= 0) {
    return { success: false, error: 'Razorpay order amount is invalid' };
  }
  if (amount !== orderAmount) {
    return { success: false, error: 'Razorpay payment amount does not match the order' };
  }
  if (
    Number.isFinite(params.escrowAmountInPaise) &&
    amount !== params.escrowAmountInPaise
  ) {
    return { success: false, error: 'Razorpay payment amount does not match the escrow' };
  }
  if (!Number.isFinite(refundedAmount) || refundedAmount !== 0) {
    return { success: false, error: 'Razorpay payment has been refunded or has an inconclusive refund state' };
  }

  return { success: true, payment, order };
}
