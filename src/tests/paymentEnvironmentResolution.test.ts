import { it } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../config/prisma';
import { resolvePaymentEnvironmentForPayment } from '../services/paymentService';

it('resolves environment through the payment transaction when orderId is a booking id', async () => {
  const db = prisma as any;
  const originalEscrowFindFirst = db.escrow.findFirst;
  const originalTransactionFindFirst = db.transaction.findFirst;
  const originalPaymentOrderFindUnique = db.paymentOrderEnvironment.findUnique;

  db.escrow.findFirst = async () => ({ metadata: {} });
  db.transaction.findFirst = async () => ({ razorpayOrderId: 'rzp-order-from-payment' });
  db.paymentOrderEnvironment.findUnique = async ({ where }: { where: { razorpayOrderId: string } }) =>
    where.razorpayOrderId === 'booking-order-id'
      ? null
      : { paymentEnvironment: 'test' };

  try {
    const environment = await resolvePaymentEnvironmentForPayment(
      'pay-test-id',
      'booking-order-id',
    );
    assert.equal(environment, 'test');
  } finally {
    db.escrow.findFirst = originalEscrowFindFirst;
    db.transaction.findFirst = originalTransactionFindFirst;
    db.paymentOrderEnvironment.findUnique = originalPaymentOrderFindUnique;
  }
});
