type RazorpayOrderPayment = {
  id?: unknown;
  order_id?: unknown;
  amount?: unknown;
  currency?: unknown;
  status?: unknown;
  captured?: unknown;
  created_at?: unknown;
};

export function selectRazorpayPaymentIdFromOrderPayments(
  payments: unknown[],
  orderId: string,
  expectedAmountInPaise: number,
): string | null {
  if (!orderId || !Number.isSafeInteger(expectedAmountInPaise) || expectedAmountInPaise <= 0) {
    return null;
  }

  const matchingPayments = payments
    .filter(
      (payment): payment is RazorpayOrderPayment =>
        payment !== null && typeof payment === 'object',
    )
    .filter(
      (payment) =>
        typeof payment.id === 'string' &&
        payment.id.length > 0 &&
        payment.order_id === orderId &&
        Number(payment.amount) === expectedAmountInPaise &&
        String(payment.currency || '').toUpperCase() === 'INR',
    )
    .sort(
      (first, second) =>
        Number(second.created_at || 0) - Number(first.created_at || 0),
    );

  const capturedPayment = matchingPayments.find(
    (payment) => payment.status === 'captured' || payment.captured === true,
  );
  const paymentId = capturedPayment?.id || matchingPayments[0]?.id;
  return typeof paymentId === 'string' ? paymentId : null;
}
