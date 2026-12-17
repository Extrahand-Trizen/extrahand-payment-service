import { Prisma } from '@prisma/client';
import { getCurrentPaymentEnvironment, prisma } from '../config/prisma';
import { getPaymentClient } from '../config/paymentEnvironment';
import logger from '../config/logger';
import { getOrderDetails, getPaymentDetails } from './paymentService';
import { updateEscrowOnPaymentCapture } from './escrowService';
import { validateCapturedRazorpayPayment } from '../utils/capturedPaymentValidation';

const RECOVERY_CURSOR_KEY = 'book_now_pending_payment_recovery_cursor_20261217_1621_ist';
const MIN_PENDING_AGE_MS = 60_000;
const RECOVERY_START_AT = new Date('2026-12-17T16:21:00+05:30');

export function pendingBookNowPaymentCreatedAtRange(
  now = new Date(),
): { gte: Date; lte: Date } {
  return {
    gte: RECOVERY_START_AT,
    lte: new Date(now.getTime() - MIN_PENDING_AGE_MS),
  };
}

export function pendingBookNowPaymentRecoveryEnabled(): boolean {
  return String(process.env.BOOK_NOW_PENDING_PAYMENT_RECOVERY_ENABLED ?? 'false')
    .toLowerCase() === 'true';
}

export async function reconcilePendingBookNowPayments(limit = 10): Promise<{
  scanned: number;
  verifiedCaptured: number;
  errors: number;
}> {
  const paymentEnvironment = getCurrentPaymentEnvironment();
  if (!paymentEnvironment) {
    throw new Error('Payment environment is required for pending Book Now recovery');
  }

  const boundedLimit =
    Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 50) : 10;
  const checkpoint = await prisma.systemConfig.findUnique({
    where: { configKey: RECOVERY_CURSOR_KEY },
    select: { configValue: true },
  });
  const checkpointValue =
    checkpoint?.configValue &&
    typeof checkpoint.configValue === 'object' &&
    !Array.isArray(checkpoint.configValue)
      ? (checkpoint.configValue as Record<string, unknown>)
      : {};
  const cursorCreatedAt = new Date(String(checkpointValue.createdAt || ''));
  const cursorId = String(checkpointValue.id || '');
  const hasCursor = Number.isFinite(cursorCreatedAt.getTime()) && Boolean(cursorId);

  const escrows = await prisma.escrow.findMany({
    where: {
      status: 'pending',
      paymentStatus: 'pending',
      taskId: { startsWith: 'booknow-pending-' },
      createdAt: pendingBookNowPaymentCreatedAtRange(),
      ...(hasCursor
        ? {
            AND: [{
              OR: [
                { createdAt: { gt: cursorCreatedAt } },
                { createdAt: cursorCreatedAt, id: { gt: cursorId } },
              ],
            }],
          }
        : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: boundedLimit,
  });

  let verifiedCaptured = 0;
  let errors = 0;
  for (const escrow of escrows) {
    try {
      const orderResult = await getOrderDetails(
        escrow.razorpayOrderId,
        paymentEnvironment,
      );
      if (!orderResult.success || !orderResult.order) {
        errors += 1;
        logger.warn('[BookNowPendingPaymentRecovery] Razorpay order could not be verified', {
          escrowId: escrow.escrowId,
          error: orderResult.error || 'Order details were unavailable',
        });
        continue;
      }

      const payments = await getPaymentClient(paymentEnvironment).orders.fetchPayments(
        escrow.razorpayOrderId,
      );
      const candidates = Array.isArray(payments?.items)
        ? payments.items.filter(
            (payment) =>
              String(payment.status || '').toLowerCase() === 'captured' &&
              payment.captured === true,
          )
        : [];

      for (const candidate of candidates) {
        const paymentId = String(candidate.id || '').trim();
        if (!paymentId) continue;
        const paymentResult = await getPaymentDetails(paymentId, paymentEnvironment);
        if (!paymentResult.success) {
          errors += 1;
          continue;
        }
        const validation = validateCapturedRazorpayPayment({
          payment: paymentResult.payment,
          order: orderResult.order,
          expectedPaymentId: paymentId,
          expectedOrderId: escrow.razorpayOrderId,
          escrowAmountInPaise: Number(escrow.amount),
        });
        if (!validation.success) {
          errors += 1;
          logger.error('[BookNowPendingPaymentRecovery] Captured payment did not match its escrow', {
            escrowId: escrow.escrowId,
            razorpayOrderId: escrow.razorpayOrderId,
            error: validation.error,
          });
          continue;
        }

        const capture = await updateEscrowOnPaymentCapture(
          escrow.razorpayOrderId,
          paymentId,
          'captured',
          validation.payment,
          { captureAuthoritativelyVerified: true },
        );
        if (!capture.success) {
          throw new Error(capture.error || 'Verified capture could not be persisted');
        }
        verifiedCaptured += 1;
        break;
      }
    } catch (error) {
      errors += 1;
      logger.error('[BookNowPendingPaymentRecovery] Provider verification failed', {
        escrowId: escrow.escrowId,
        bookingOrderId: escrow.bookingOrderId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const nextCursor =
    escrows.length === boundedLimit
      ? {
          createdAt: escrows[escrows.length - 1].createdAt.toISOString(),
          id: escrows[escrows.length - 1].id,
        }
      : {};
  await prisma.systemConfig.upsert({
    where: { configKey: RECOVERY_CURSOR_KEY },
    create: {
      configKey: RECOVERY_CURSOR_KEY,
      configValue: nextCursor as Prisma.InputJsonValue,
      description: 'Cursor for pending Book Now payment verification',
      category: 'reconciliation',
    },
    update: { configValue: nextCursor as Prisma.InputJsonValue },
  });

  return { scanned: escrows.length, verifiedCaptured, errors };
}
