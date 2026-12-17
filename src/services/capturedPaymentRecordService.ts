import { Prisma, type Escrow } from '@prisma/client';
import { prisma } from '../config/prisma';
import { getPaymentClient, normalizePaymentEnvironment } from '../config/paymentEnvironment';
import { getOrderDetails, getPaymentDetails } from './paymentService';
import { createLedgerEntry, getEscrowBalance } from './ledgerService';
import { validateCapturedRazorpayPayment } from '../utils/capturedPaymentValidation';
import { sanitizeRazorpayPaymentData } from '../utils/paymentSanitizer';

export async function ensureCapturedPaymentRecords(params: {
  escrow: Escrow;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  paymentData?: Record<string, unknown> | null;
}): Promise<{ transactionId: string }> {
  const { escrow, razorpayOrderId, razorpayPaymentId, paymentData } = params;
  const existingTransaction = await prisma.transaction.findUnique({
    where: { razorpayPaymentId },
    select: { id: true, razorpayOrderId: true },
  });
  if (existingTransaction && existingTransaction.razorpayOrderId !== razorpayOrderId) {
    throw new Error('Razorpay payment is already linked to a different order');
  }

  const paymentMethod =
    typeof paymentData?.method === 'string' ? paymentData.method : undefined;
  const transaction = await prisma.transaction.upsert({
    where: { razorpayPaymentId },
    create: {
      userId: escrow.posterUid,
      taskId: escrow.taskId,
      razorpayOrderId,
      razorpayPaymentId,
      amount: escrow.amountInRupees,
      currency: escrow.currency || 'INR',
      status: 'captured',
      paymentMethod,
      metadata: paymentData
        ? { payment: paymentData as Prisma.InputJsonValue }
        : undefined,
    },
    update: {
      taskId: escrow.taskId,
      razorpayOrderId,
      amount: escrow.amountInRupees,
      currency: escrow.currency || 'INR',
      status: 'captured',
      paymentMethod,
      metadata: paymentData
        ? { payment: paymentData as Prisma.InputJsonValue }
        : undefined,
    },
    select: { id: true },
  });

  const existingLedger = await prisma.ledger.findFirst({
    where: { razorpayPaymentId, type: 'payment' },
    select: { id: true, escrowId: true, paymentTransactionId: true },
  });
  if (existingLedger) {
    if (
      existingLedger.escrowId !== escrow.id ||
      existingLedger.paymentTransactionId !== transaction.id
    ) {
      throw new Error('Captured payment ledger is linked to a different escrow or transaction');
    }
    return { transactionId: transaction.id };
  }

  const balanceResult = await getEscrowBalance(escrow.id);
  if (!balanceResult) throw new Error('Could not calculate the escrow balance for payment capture');
  const ledgerResult = await createLedgerEntry({
    escrowId: escrow.id,
    paymentTransactionId: transaction.id,
    type: 'payment',
    amount: escrow.amountInRupees,
    balanceBefore: balanceResult.balance || new Prisma.Decimal('0.00'),
    balanceAfter: escrow.amountInRupees,
    description: `Payment captured for escrow ${escrow.escrowId}`,
    metadata: { razorpayPaymentId, razorpayOrderId, escrowId: escrow.escrowId },
  });
  if (ledgerResult.success) return { transactionId: transaction.id };

  const concurrentLedger = await prisma.ledger.findFirst({
    where: { razorpayPaymentId, type: 'payment' },
    select: { id: true, escrowId: true, paymentTransactionId: true },
  });
  if (
    concurrentLedger?.escrowId === escrow.id &&
    concurrentLedger.paymentTransactionId === transaction.id
  ) {
    return { transactionId: transaction.id };
  }
  throw new Error(ledgerResult.error || 'Failed to persist captured payment ledger entry');
}

export async function repairCapturedPaymentRecords(
  escrow: Escrow,
): Promise<{ razorpayPaymentId: string; escrow: Escrow }> {
  let latestEscrow = escrow;
  let paymentId = String(escrow.razorpayPaymentId || '').trim();
  let paymentData =
    escrow.razorpayPaymentData &&
    typeof escrow.razorpayPaymentData === 'object' &&
    !Array.isArray(escrow.razorpayPaymentData)
      ? (escrow.razorpayPaymentData as Record<string, unknown>)
      : null;

  if (!paymentId) {
    const metadata =
      escrow.metadata && typeof escrow.metadata === 'object' && !Array.isArray(escrow.metadata)
        ? (escrow.metadata as Record<string, unknown>)
        : {};
    const environmentRow = await prisma.paymentOrderEnvironment.findUnique({
      where: { razorpayOrderId: escrow.razorpayOrderId },
      select: { paymentEnvironment: true },
    });
    const environment = normalizePaymentEnvironment(
      environmentRow?.paymentEnvironment || metadata.paymentEnvironment,
    );
    const orderResult = await getOrderDetails(escrow.razorpayOrderId, environment);
    if (!orderResult.success || !orderResult.order) {
      throw new Error(orderResult.error || 'Captured Razorpay order could not be verified');
    }
    const paymentsResult = await getPaymentClient(environment).orders.fetchPayments(
      escrow.razorpayOrderId,
    );
    const paymentItems = Array.isArray(paymentsResult?.items) ? paymentsResult.items : [];
    for (const candidate of paymentItems) {
      const candidateId = String(candidate.id || '').trim();
      if (!candidateId) continue;
      const paymentResult = await getPaymentDetails(candidateId, environment);
      if (!paymentResult.success) continue;
      const validation = validateCapturedRazorpayPayment({
        payment: paymentResult.payment,
        order: orderResult.order,
        expectedPaymentId: candidateId,
        expectedOrderId: escrow.razorpayOrderId,
      });
      if (
        !validation.success ||
        Number(validation.payment.amount) !== Number(escrow.amount) ||
        String(validation.payment.currency || '').toUpperCase() !==
          String(escrow.currency || '').toUpperCase()
      ) {
        continue;
      }
      paymentId = candidateId;
      paymentData = sanitizeRazorpayPaymentData(validation.payment) as Record<string, unknown>;
      break;
    }
    if (!paymentId || !paymentData) {
      throw new Error('No captured Razorpay payment matched the captured escrow');
    }

    await prisma.escrow.updateMany({
      where: {
        id: escrow.id,
        status: 'held',
        paymentStatus: 'captured',
        razorpayPaymentId: null,
      },
      data: { razorpayPaymentId: paymentId, razorpayPaymentData: paymentData as Prisma.InputJsonValue },
    });
    const refreshed = await prisma.escrow.findUnique({ where: { id: escrow.id } });
    if (!refreshed) throw new Error('Captured escrow disappeared during reconciliation');
    latestEscrow = refreshed;
    paymentId = String(refreshed.razorpayPaymentId || '').trim();
    paymentData =
      refreshed.razorpayPaymentData &&
      typeof refreshed.razorpayPaymentData === 'object' &&
      !Array.isArray(refreshed.razorpayPaymentData)
        ? (refreshed.razorpayPaymentData as Record<string, unknown>)
        : paymentData;
  }

  if (!paymentId) throw new Error('Captured escrow has no Razorpay payment ID');
  await ensureCapturedPaymentRecords({
    escrow: latestEscrow,
    razorpayOrderId: latestEscrow.razorpayOrderId,
    razorpayPaymentId: paymentId,
    paymentData,
  });
  return { razorpayPaymentId: paymentId, escrow: latestEscrow };
}
