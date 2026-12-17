import { razorpay } from '../config/razorpay';
import logger from '../config/logger';
import { resolveEscrowTaskAmountForPayout } from '../utils/escrowFinanceUtils';
import { ensurePostgresReady, isPostgresConnected } from '../config/database';
import { REVIEW_ORDER_ID_PREFIX } from '../utils/reviewBypass';
import {
  getOperationsBookingEscrowLinkError,
  getOperationsBookingCouponFlagError,
  getOperationsBookingEscrowReassignmentError,
  isEligibleOperationsBookingCouponRedemption,
  isReassignablePendingOperationsTransaction,
  isReusableOperationsBookingEscrow,
  isReusableOperationsBookingTransaction,
} from '../utils/operationsBookingEscrowValidation';
// PaymentTransaction model removed - using Postgres Ledger instead
import { createOrder, getOrderDetails, getPaymentDetails } from './paymentService';
import {
  getPaymentClient,
  normalizePaymentEnvironment,
  resolvePaymentEnvironment,
} from '../config/paymentEnvironment';
import { sanitizeRazorpayOrderData, sanitizeRazorpayData, sanitizeRazorpayPaymentData } from '../utils/paymentSanitizer';
import { getPostgresPoolStats, prisma, prismaDev } from '../config/prisma';
import { CategoryFeeMode, Prisma } from '@prisma/client';
import {
  getFeeStructureForCategory,
  pickCategoryFeeConfigKey,
  resolveBiddingPayoutFeePercents,
  resolveEscrowCategoryFeeConfigKey,
} from './feeConfigService';
import { createLedgerEntry, getEscrowBalance } from './ledgerService';
import { ensureCapturedPaymentRecords } from './capturedPaymentRecordService';
import { EmailServiceClient } from '../clients/EmailServiceClient';
import { fireWhatsAppNotify } from '../clients/WhatsAppClient';
import {
  notifyPaymentReceived,
  notifyPayoutCompleted,
} from './paymentNotificationService';
import { logEscrowCreated, logPaymentCaptured, logPaymentFailed } from './auditLogService';
import mongoose from 'mongoose';
import { buildEscrowMetadataSnapshot, getTaskDisplayTitleFromEscrow } from '../utils/escrowMetadataSnapshot';
import { applyExtraCoinsForBooking, previewExtraCoinsRedemption } from './extraCoinsService';
import { paymentRewardsFlags } from '../config/rewardsFlags';
import { CoinUsageConfigProvider } from '../rewards/config/CoinUsageConfigProvider';
import { CouponClient } from '../clients/CouponClient';
import { recalculateBookNowTotalsAfterCouponDiscount } from './bookNowGstService';
import {
  isEscrowActiveHeldRecord,
  isEscrowPaidRecord,
  resolveEscrowPaymentTransition,
} from '../utils/escrowPaymentState';
import {
  bindRecurringVisitCapture,
  ensureDuplicateVisitPaymentRefund,
  recurringVisitCaptureScope,
  type DuplicateVisitRefundStatus,
} from './recurringVisitCaptureService';
import { enqueueBookNowPaymentCapturedCallback } from './bookNowPaymentCallbackQueue';

/**
 * Generate unique escrow ID
 */
function generateEscrowId(): string {
  return `escrow_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

/** Book Now order id — column when migrated, else metadata from createEscrow. */
export async function findEscrowByRazorpayOrderId(razorpayOrderId: string) {
  const id = razorpayOrderId?.trim();
  if (!id) return null;

  const byUnique = await prisma.escrow.findUnique({ where: { razorpayOrderId: id } });
  if (byUnique) return byUnique;

  if (prismaDev) {
    const byDev = await prismaDev.escrow.findUnique({ where: { razorpayOrderId: id } });
    if (byDev) return byDev;
  }

  return null;
}

export function resolveEscrowBookingOrderId(escrow: {
  bookingOrderId?: string | null;
  metadata?: unknown;
}): string | null {
  const column = escrow.bookingOrderId?.trim();
  if (column) return column;

  if (!escrow.metadata || typeof escrow.metadata !== 'object' || Array.isArray(escrow.metadata)) {
    return null;
  }
  const fromMeta = (escrow.metadata as Record<string, unknown>).bookingOrderId;
  return typeof fromMeta === 'string' && fromMeta.trim() ? fromMeta.trim() : null;
}

export async function findEscrowByBookingOrderId(bookingOrderId: string) {
  const id = bookingOrderId?.trim();
  if (!id) return null;

  let byColumn = await prisma.escrow.findFirst({
    where: { bookingOrderId: id },
    orderBy: { createdAt: 'desc' },
  });
  
  if (!byColumn && prismaDev) {
    byColumn = await prismaDev.escrow.findFirst({
      where: { bookingOrderId: id },
      orderBy: { createdAt: 'desc' },
    });
  }
  
  if (byColumn) return byColumn;

  let byMetadata = await prisma.escrow.findFirst({
    where: {
      metadata: {
        path: ['bookingOrderId'],
        equals: id,
      },
    },
    orderBy: { createdAt: 'desc' },
  });
  
  if (!byMetadata && prismaDev) {
    byMetadata = await prismaDev.escrow.findFirst({
      where: {
        metadata: {
          path: ['bookingOrderId'],
          equals: id,
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }
  
  return byMetadata;
}

export function isBookNowEscrowRecord(escrow: {
  bookingOrderId?: string | null;
  metadata?: unknown;
}): boolean {
  if (resolveEscrowBookingOrderId(escrow)) return true;
  if (!escrow.metadata || typeof escrow.metadata !== 'object' || Array.isArray(escrow.metadata)) {
    return false;
  }
  return (escrow.metadata as Record<string, unknown>).bookingMode === 'book_now';
}

function generatePaymentTransactionId(): string {
  return `txn_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

function readPendingCustomerCoinDiscountRupees(metadata: unknown): Prisma.Decimal {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return new Prisma.Decimal('0.00');
  }
  const record = metadata as Record<string, unknown>;
  const raw =
    record.pendingCustomerCoinDiscountRupees ??
    record.customerCoinDiscountRupees ??
    0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return new Prisma.Decimal('0.00');
  }
  return new Prisma.Decimal(parsed.toFixed(2));
}

async function redeemCustomerCoinsOnEscrowCapture(postgresEscrow: {
  escrowId: string;
  taskId: string;
  posterUid: string;
  metadata: unknown;
}): Promise<void> {
  const escrowMetadata = postgresEscrow.metadata;
  const pendingRupees = readPendingCustomerCoinDiscountRupees(escrowMetadata);
  if (pendingRupees.lessThanOrEqualTo(0)) {
    return;
  }

  try {
    const redeem = await applyExtraCoinsForBooking({
      userId: postgresEscrow.posterUid,
      bookingId: postgresEscrow.escrowId,
      taskId: postgresEscrow.taskId,
      maxRedeemRupees: pendingRupees,
    });

    if (!redeem.success) {
      logger.error('[escrowService] customer coin redeem failed after payment capture', {
        escrowId: postgresEscrow.escrowId,
        taskId: postgresEscrow.taskId,
        posterUid: postgresEscrow.posterUid,
        pendingRupees: pendingRupees.toString(),
        error: redeem.error,
      });
      return;
    }

    logger.info('[escrowService] customer coins redeemed after payment capture', {
      escrowId: postgresEscrow.escrowId,
      taskId: postgresEscrow.taskId,
      posterUid: postgresEscrow.posterUid,
      redeemedRupees: redeem.redeemedRupees,
      redeemedCoins: redeem.redeemedCoins,
      duplicate: redeem.duplicate === true,
    });
  } catch (coinError: any) {
    logger.error('[escrowService] customer coin redeem threw after payment capture', {
      escrowId: postgresEscrow.escrowId,
      taskId: postgresEscrow.taskId,
      posterUid: postgresEscrow.posterUid,
      pendingRupees: pendingRupees.toString(),
      error: coinError?.message || 'Unknown error',
    });
  }
}

/**
 * Calculate auto-release days from auto-release date and creation date
 */
function calculateAutoReleaseDays(autoReleaseDate: Date | null, createdAt: Date): number | null {
  if (!autoReleaseDate) return null;
  const millisecondsPerDay = 1000 * 60 * 60 * 24;
  const daysDifference = Math.ceil(
    (autoReleaseDate.getTime() - createdAt.getTime()) / millisecondsPerDay
  );
  return daysDifference > 0 ? daysDifference : null;
}

/**
 * Convert Postgres escrow to format expected by frontend (backward compatibility)
 * Computes derived fields: autoReleaseEnabled, autoReleaseAfterDays
 * Queries related tables for: releaseTransactionId, refundTransactionId, refundReason
 */
export async function convertPostgresEscrowToFrontendFormat(postgresEscrow: any): Promise<any> {
  if (!postgresEscrow) return null;

  // Compute derived fields
  const isAutoReleaseEnabled = postgresEscrow.autoReleaseDate !== null;
  const autoReleaseDays = calculateAutoReleaseDays(
    postgresEscrow.autoReleaseDate,
    postgresEscrow.createdAt
  );

  // Query related tables for transaction IDs and refund reason
  let releaseTransactionId: string | null = null;
  let refundTransactionId: string | null = null;
  let refundReason: string | null = null;

  try {
    // Get release transaction ID from Payout table
    if (postgresEscrow.status === 'released') {
      const completedPayout = await prisma.payout.findFirst({
        where: {
          escrowId: postgresEscrow.id,
          status: 'completed',
        },
        orderBy: { createdAt: 'desc' },
        select: { payoutId: true },
      });
      releaseTransactionId = completedPayout?.payoutId || null;
    }

    // Get refund transaction ID and reason from Refund table
    if (postgresEscrow.status === 'refunded') {
      const completedRefund = await prisma.refund.findFirst({
        where: {
          escrowId: postgresEscrow.id,
          status: 'completed',
        },
        orderBy: { createdAt: 'desc' },
        select: { refundId: true, reason: true },
      });
      refundTransactionId = completedRefund?.refundId || null;
      refundReason = completedRefund?.reason || null;
    }
  } catch (error: any) {
    // Log but don't fail - these are optional fields
    logger.warn('Error querying related tables for escrow conversion:', {
      escrowId: postgresEscrow.escrowId,
      error: error.message,
    });
  }

  const payoutTaskAmount = resolveEscrowTaskAmountForPayout(postgresEscrow);
  const escrowMeta =
    postgresEscrow.metadata &&
    typeof postgresEscrow.metadata === 'object' &&
    !Array.isArray(postgresEscrow.metadata)
      ? (postgresEscrow.metadata as Record<string, unknown>)
      : {};
  const taskTitle =
    typeof escrowMeta.taskTitle === 'string' && escrowMeta.taskTitle.trim()
      ? escrowMeta.taskTitle.trim()
      : undefined;

  let appliedPlatformFeePercent = postgresEscrow.appliedPlatformFeePercent?.toString() ?? null;
  let appliedGstPercent = postgresEscrow.appliedGstPercent?.toString() ?? null;

  if (!isBookNowEscrowRecord(postgresEscrow)) {
    try {
      const resolved = await resolveBiddingPayoutFeePercents({
        taskCategory: postgresEscrow.taskCategory,
        categorySlug:
          typeof escrowMeta.categorySlug === 'string' ? escrowMeta.categorySlug : undefined,
        catalogId: typeof escrowMeta.catalogId === 'string' ? escrowMeta.catalogId : undefined,
        metadata: escrowMeta,
      });
      appliedPlatformFeePercent = String(resolved.platformFeePercentage);
      appliedGstPercent = String(resolved.gstPercentage);
    } catch (error: any) {
      logger.warn('Could not resolve live bidding payout fee percents for escrow', {
        escrowId: postgresEscrow.escrowId,
        error: error?.message,
      });
    }
  }

  return {
    _id: postgresEscrow.id, // For backward compatibility
    id: postgresEscrow.id,
    escrowId: postgresEscrow.escrowId,
    razorpayOrderId: postgresEscrow.razorpayOrderId,
    taskId: postgresEscrow.taskId,
    applicationId: postgresEscrow.applicationId,
    posterUid: postgresEscrow.posterUid,
    performerUid: postgresEscrow.performerUid,
    bookingOrderId: resolveEscrowBookingOrderId(postgresEscrow),
    amount: postgresEscrow.amount.toString(),
    amountInRupees: postgresEscrow.amountInRupees.toString(),
    taskAmount: payoutTaskAmount.toString(),
    appliedPlatformFeePercent,
    appliedGstPercent,
    taskTitle,
    currency: postgresEscrow.currency,
    status: postgresEscrow.status,
    razorpayPaymentId: postgresEscrow.razorpayPaymentId,
    paymentStatus: postgresEscrow.paymentStatus,
    autoReleaseEnabled: isAutoReleaseEnabled,
    autoReleaseAfterDays: autoReleaseDays,
    autoReleaseDate: postgresEscrow.autoReleaseDate,
    heldAt: postgresEscrow.heldAt,
    releasedAt: postgresEscrow.releasedAt,
    releaseTransactionId,
    refundedAt: postgresEscrow.refundedAt,
    refundTransactionId,
    refundReason,
    errorMessage: postgresEscrow.errorMessage,
    errorCode: postgresEscrow.errorCode,
    razorpayOrderData: postgresEscrow.razorpayOrderData || null,
    razorpayPaymentData: postgresEscrow.razorpayPaymentData || null,
    metadata: postgresEscrow.metadata || null,
    taskCategory: postgresEscrow.taskCategory || null,
    appliedRazorpayGstPercent: postgresEscrow.appliedRazorpayGstPercent?.toString() ?? null,
    createdAt: postgresEscrow.createdAt,
    updatedAt: postgresEscrow.updatedAt,
  };
}

/**
 * Create escrow - Hold funds when offer is accepted
 * Now uses Postgres only (migrated from hybrid MongoDB + Postgres)
 */
export async function createEscrow(params: {
  taskId: string;
  applicationId?: string;
  posterUid: string;
  performerUid: string;
  amount: number; // Amount in rupees (full amount including fees)
  taskAmount?: number; // Base task amount in rupees (excluding platform fee and GST)
  currency?: string;
  autoReleaseAfterDays?: number;
  taskCategory?: string;
  metadata?: Record<string, any>;
  authenticatedUid?: string | null;
  idempotencyKey?: string;
  preCapturedPayment?: {
    id: string;
    order_id: string;
    amount: number;
    currency: string;
    paymentEnvironment: 'live' | 'test';
  };
}): Promise<{ success: boolean; escrow?: any; order?: any; isFree?: boolean; error?: string }> {
  const initiationStartedAt = Date.now();
  const timings: Record<string, number> = {};
  const logInitiationTiming = (status: 'completed' | 'failed', error?: string) => {
    const data = {
      taskId: params.taskId,
      durationMs: Date.now() - initiationStartedAt,
      timings,
      postgresPool: getPostgresPoolStats(),
      ...(error ? { error } : {}),
    };
    if (status === 'completed') {
      logger.info('[PAYMENT_INITIATION_TIMING] Escrow initiation completed', data);
    } else {
      logger.warn('[PAYMENT_INITIATION_TIMING] Escrow initiation failed', data);
    }
  };
  try {
    const {
      taskId,
      applicationId,
      posterUid,
      performerUid,
      amount,
      taskAmount,
      currency = 'INR',
      autoReleaseAfterDays,
      taskCategory,
      metadata = {},
      authenticatedUid,
      idempotencyKey,
      preCapturedPayment,
    } = params;

    // Validate amount
    if (!amount || amount <= 0) {
      return { success: false, error: 'Invalid amount' };
    }

    const postgresReadyStartedAt = Date.now();
    const postgresReady = await ensurePostgresReady();
    timings.postgresReadyMs = Date.now() - postgresReadyStartedAt;
    if (!postgresReady) {
      logInitiationTiming('failed', 'Payment database not ready');
      return {
        success: false,
        error: 'Payment database not ready. Please try again in a moment.',
      };
    }

    const escrowId = generateEscrowId();

    // Coupon applies on eligible service (pre-GST) amounts; GST is recalculated on discounted subtotals.
    let amountAfterCoupon = new Prisma.Decimal(amount.toFixed(2));
    let couponDiscountRupees = new Prisma.Decimal('0.00');
    let couponRedemptionId: string | null = null;
    let couponId: string | null = null;
    let couponCodeApplied: string | null = null;
    let adjustedGstRupees: number | null = null;
    let adjustedServiceSubtotal: number | null = null;

    const rawCouponCode = String(metadata?.couponCode || '').trim();
    if (rawCouponCode) {
      const isBookNow = metadata?.bookingMode === 'book_now';
      const flowType = isBookNow ? 'BOOK_NOW' : 'POST_COMPARE';
      const serviceIds = Array.isArray(metadata?.couponServiceIds)
        ? metadata.couponServiceIds.map((s: unknown) => String(s).trim()).filter(Boolean)
        : Array.isArray(metadata?.skuSlugs)
          ? metadata.skuSlugs.map((s: unknown) => String(s).trim()).filter(Boolean)
          : typeof metadata?.categorySlug === 'string' && metadata.categorySlug.trim()
            ? [metadata.categorySlug.trim()]
            : [];

      const lineItems = Array.isArray(metadata?.couponLineItems)
        ? metadata.couponLineItems
            .map((row: any) => ({
              serviceId: String(row?.serviceId || '').trim(),
              amount: Number(row?.amount) || 0,
              skuSlug: row?.skuSlug ? String(row.skuSlug).trim() : undefined,
              categorySlug: row?.categorySlug ? String(row.categorySlug).trim() : undefined,
              lineKey: row?.lineKey ? String(row.lineKey).trim() : undefined,
            }))
            .filter((row: { serviceId: string; amount: number }) => row.serviceId && row.amount > 0)
        : [];

      const couponStartedAt = Date.now();
      const reserve = await CouponClient.reserve({
        couponCode: rawCouponCode,
        userId: posterUid,
        flowType,
        amount: Number(amount.toFixed(2)),
        serviceIds,
        lineItems,
        bookingOrderId:
          typeof metadata.bookingOrderId === 'string' ? metadata.bookingOrderId : null,
        taskId,
      });
      timings.couponReserveMs = Date.now() - couponStartedAt;

      if (!reserve.success || !reserve.redemption) {
        logInitiationTiming(
          'failed',
          reserve.message || reserve.error || 'Invalid coupon',
        );
        return {
          success: false,
          error: reserve.message || reserve.error || 'Invalid coupon',
          code: reserve.code,
        } as any;
      }

      couponRedemptionId = reserve.redemption.id;
      couponId = reserve.redemption.couponId;
      couponCodeApplied = reserve.redemption.couponCode;
      couponDiscountRupees = new Prisma.Decimal(
        Number(reserve.redemption.discountAmount || 0).toFixed(2)
      );

      const eligibleServiceIds = Array.isArray(reserve.redemption.eligibleServiceIds)
        ? reserve.redemption.eligibleServiceIds.map((s: unknown) => String(s).trim()).filter(Boolean)
        : [];
      const eligibleLineKeys = Array.isArray(reserve.redemption.eligibleLineKeys)
        ? reserve.redemption.eligibleLineKeys.map((key: unknown) => String(key).trim()).filter(Boolean)
        : [];

      if (isBookNow && Array.isArray(metadata?.gstByCategory) && metadata.gstByCategory.length > 0) {
        const gstRows = metadata.gstByCategory
          .map((row: any) => ({
            categoryKey: String(row?.categoryKey || '').trim(),
            subtotal: Number(row?.subtotal) || 0,
            gstPercentage: Number(row?.gstPercentage) || 0,
            gstAmount: Number(row?.gstAmount) || 0,
          }))
          .filter((row) => row.categoryKey && row.subtotal > 0);

        if (gstRows.length > 0) {
          const categoryKeysFromEligible = new Set<string>();
          if (Array.isArray(lineItems)) {
            const eligibleLineKeySet = new Set(eligibleLineKeys);
            const eligibleLower = new Set(eligibleServiceIds.map((s) => s.toLowerCase()));
            for (const item of lineItems) {
              const isEligible = eligibleLineKeySet.size > 0
                ? Boolean(item.lineKey && eligibleLineKeySet.has(item.lineKey))
                : Boolean(
                    (item.serviceId && eligibleLower.has(item.serviceId.toLowerCase())) ||
                    (item.skuSlug && eligibleLower.has(item.skuSlug.toLowerCase()))
                  );
              if (isEligible) {
                if (item.categorySlug) {
                  categoryKeysFromEligible.add(item.categorySlug.toLowerCase());
                }
              }
            }
          }
          const eligibleForGst = [
            ...new Set([...eligibleServiceIds, ...categoryKeysFromEligible]),
          ];

          const recalculated = recalculateBookNowTotalsAfterCouponDiscount({
            categories: gstRows,
            couponDiscountRupees: Number(couponDiscountRupees.toString()),
            eligibleServiceIds: eligibleForGst,
          });
          adjustedGstRupees = recalculated.gst;
          adjustedServiceSubtotal = recalculated.subtotal;
          amountAfterCoupon = new Prisma.Decimal(recalculated.total.toFixed(2));
        } else {
          amountAfterCoupon = Prisma.Decimal.max(
            new Prisma.Decimal(amount.toFixed(2)).sub(couponDiscountRupees).toDecimalPlaces(2),
            new Prisma.Decimal('0.00')
          );
        }
      } else {
        amountAfterCoupon = Prisma.Decimal.max(
          new Prisma.Decimal(amount.toFixed(2)).sub(couponDiscountRupees).toDecimalPlaces(2),
          new Prisma.Decimal('0.00')
        );
      }

      // Safety: reserved coupon must reduce the Razorpay charge. If GST-key matching
      // failed to apply the discount, fall back to a plain subtraction.
      const originalAmount = new Prisma.Decimal(amount.toFixed(2));
      if (couponDiscountRupees.gt(0) && amountAfterCoupon.gte(originalAmount)) {
        logger.warn('[escrowService] coupon did not reduce payable; applying fallback', {
          taskId,
          couponCode: couponCodeApplied,
          couponDiscountRupees: couponDiscountRupees.toString(),
          originalAmount: originalAmount.toString(),
          eligibleServiceIds,
        });
        amountAfterCoupon = Prisma.Decimal.max(
          originalAmount.sub(couponDiscountRupees).toDecimalPlaces(2),
          new Prisma.Decimal('0.00')
        );
      }
    }

    const isBookNowEscrow = metadata?.bookingMode === 'book_now';
    const categoryFeeKey = resolveEscrowCategoryFeeConfigKey({
      taskCategory,
      categorySlug:
        typeof metadata.categorySlug === 'string' ? metadata.categorySlug : undefined,
      catalogId: typeof metadata.catalogId === 'string' ? metadata.catalogId : undefined,
      metadata,
    });
    const feeConfigStartedAt = Date.now();
    const feeStructurePromise = getFeeStructureForCategory(categoryFeeKey, {
      mode: isBookNowEscrow ? CategoryFeeMode.BOOK_NOW : CategoryFeeMode.BIDDING,
    }).then(
      (feeStructure) => ({ feeStructure }),
      (error: unknown) => ({ error }),
    );

    const coinConfigStartedAt = Date.now();
    const coinCaps = await CoinUsageConfigProvider.getCapPercents();
    timings.coinConfigMs = Date.now() - coinConfigStartedAt;
    const posterCapPercent = paymentRewardsFlags.CUSTOMER_BOOKING_COIN_CAP_ENABLED
      ? coinCaps.posterBooking.toFixed(4)
      : '1.0000';
    // ExtraCoins cap applies to amount AFTER coupon
    const maxCustomerCoinDiscount = amountAfterCoupon
      .mul(new Prisma.Decimal(posterCapPercent))
      .toDecimalPlaces(2);
    const requestedCoinDiscountRaw = Number(metadata?.requestedCoinDiscountRupees || 0);
    const requestedCoinDiscount = Number.isFinite(requestedCoinDiscountRaw)
      ? new Prisma.Decimal(Math.max(requestedCoinDiscountRaw, 0).toFixed(2))
      : new Prisma.Decimal('0.00');

    // Reserve discount for Razorpay order only; wallet is debited after payment capture.
    let pendingCoinRupees = new Prisma.Decimal('0.00');
    let pendingCoinUnits = new Prisma.Decimal('0.00');
    if ((metadata?.useExtraCoins === true || requestedCoinDiscount.gt(0)) && maxCustomerCoinDiscount.gt(0)) {
      const cap = requestedCoinDiscount.gt(0)
        ? (requestedCoinDiscount.lessThan(maxCustomerCoinDiscount)
            ? requestedCoinDiscount
            : maxCustomerCoinDiscount
          ).toDecimalPlaces(2)
        : maxCustomerCoinDiscount;
      const coinPreviewStartedAt = Date.now();
      try {
        const preview = await previewExtraCoinsRedemption({
          userId: posterUid,
          maxRedeemRupees: cap,
          walletRole: 'poster',
        });
        pendingCoinRupees = new Prisma.Decimal(preview.redeemableRupees);
        pendingCoinUnits = new Prisma.Decimal(preview.redeemableCoins);
        timings.coinPreviewMs = Date.now() - coinPreviewStartedAt;
      } catch (coinError: any) {
        timings.coinPreviewMs = Date.now() - coinPreviewStartedAt;
        logger.warn('[escrowService] customer coin preview failed, continuing without discount', {
          taskId,
          posterUid,
          error: coinError?.message || 'Unknown error',
        });
      }
    }

    const finalChargeAmount = Prisma.Decimal.max(
      amountAfterCoupon.sub(pendingCoinRupees).toDecimalPlaces(2),
      new Prisma.Decimal('0.00')
    );

    // Convert to paise for Razorpay
    const amountInPaise = Math.round(Number(finalChargeAmount.toString()) * 100);

    // Create Razorpay order
    const orderStartedAt = Date.now();
    const orderResult: { success: boolean; order?: any; error?: string } = preCapturedPayment
      ? {
          success: true,
          order: {
            id: preCapturedPayment.order_id,
            entity: 'order',
            amount: preCapturedPayment.amount,
            amount_paid: preCapturedPayment.amount,
            amount_due: 0,
            currency: preCapturedPayment.currency,
            receipt: `ops_${preCapturedPayment.id}`,
            status: 'paid',
            attempts: 1,
            created_at: Math.floor(Date.now() / 1000),
            paymentEnvironment: preCapturedPayment.paymentEnvironment,
          },
        }
      : await createOrder(amountInPaise, currency, {
          taskId,
          applicationId,
          posterUid,
          performerUid,
          type: 'escrow',
          ...(taskCategory ? { taskCategory } : {}),
          ...metadata,
          pendingCustomerCoinDiscountRupees: pendingCoinRupees.toString(),
          customerCoinDiscountRupees: pendingCoinRupees.toString(),
          customerCoinDiscountCoins: pendingCoinUnits.toString(),
          customerCoinDiscountCapRupees: maxCustomerCoinDiscount.toString(),
          originalAmountRupees: Number(amount.toFixed(2)),
          couponId,
          couponCode: couponCodeApplied,
          couponDiscount: couponDiscountRupees.toString(),
          couponRedemptionId,
          amountAfterCoupon: amountAfterCoupon.toString(),
        }, authenticatedUid || posterUid, idempotencyKey);
    timings.createOrderMs = Date.now() - orderStartedAt;

    if (!orderResult.success || !orderResult.order) {
      logInitiationTiming(
        'failed',
        orderResult.error || 'Failed to create Razorpay order',
      );
      if (couponRedemptionId) {
        await CouponClient.cancel(couponRedemptionId);
      }
      return { success: false, error: orderResult.error || 'Failed to create Razorpay order' };
    }

    const razorpayOrder = orderResult.order;

    const existingBreakdown =
      metadata?.amountBreakdown && typeof metadata.amountBreakdown === 'object'
        ? (metadata.amountBreakdown as Record<string, unknown>)
        : {};

    const escrowMetadata = {
      ...buildEscrowMetadataSnapshot(
        {
          ...metadata,
          ...(taskAmount
            ? {
                visitBudgetRupees: Number(taskAmount.toFixed(2)),
                originalAmountRupees: Number(amount.toFixed(2)),
              }
            : {
                originalAmountRupees: Number(amount.toFixed(2)),
              }),
          pendingCustomerCoinDiscountRupees: pendingCoinRupees.toString(),
          customerCoinDiscountRupees: pendingCoinRupees.toString(),
          customerCoinDiscountCoins: pendingCoinUnits.toString(),
          customerCoinDiscountCapRupees: maxCustomerCoinDiscount.toString(),
          ...(couponRedemptionId
            ? {
                couponId,
                couponCode: couponCodeApplied,
                couponDiscount: Number(couponDiscountRupees.toString()),
                couponDiscountRupees: couponDiscountRupees.toString(),
                couponRedemptionId,
                totalBeforeCoupon: Number(amount.toFixed(2)),
                totalAfterCoupon: Number(amountAfterCoupon.toString()),
              }
            : {}),
          amountBreakdown: {
            ...existingBreakdown,
            originalAmount: Number(amount.toFixed(2)),
            ...(adjustedServiceSubtotal != null ? { taskAmount: adjustedServiceSubtotal } : {}),
            ...(adjustedGstRupees != null ? { gst: adjustedGstRupees } : {}),
            couponDiscount: Number(couponDiscountRupees.toString()),
            extraCoinsDiscount: Number(pendingCoinRupees.toString()),
            totalAfterCoupon: Number(amountAfterCoupon.toString()),
            finalPayableAmount: Number(finalChargeAmount.toString()),
            totalPaid: Number(finalChargeAmount.toString()),
          },
          ...(String(razorpayOrder.id).startsWith(REVIEW_ORDER_ID_PREFIX)
            ? { reviewBypass: true }
            : {}),
          paymentEnvironment: razorpayOrder.paymentEnvironment || 'live',
        } as Record<string, unknown>,
        { taskCategory: taskCategory ?? null }
      ),
      platformCommissionRateVersion: 2,
    };

    // Calculate auto-release date if enabled
    let autoReleaseDate: Date | null = null;
    if (autoReleaseAfterDays && autoReleaseAfterDays > 0) {
      autoReleaseDate = new Date();
      autoReleaseDate.setDate(autoReleaseDate.getDate() + autoReleaseAfterDays);
    }

    // Sanitize Razorpay order data before storing (remove sensitive information)
    const sanitizedOrderData = sanitizeRazorpayOrderData(razorpayOrder);

    // Create escrow record
    // Convert amounts to Prisma Decimal
    const amountDecimal = new Prisma.Decimal(amountInPaise.toString());
    const amountInRupeesDecimal = finalChargeAmount;
    const taskAmountDecimal = taskAmount 
      ? new Prisma.Decimal(taskAmount.toFixed(2))
      : null;

    try {
      // Resolve fee structure for this category and snapshot applied percentages
      const feeResult = await feeStructurePromise;
      timings.feeConfigMs = Date.now() - feeConfigStartedAt;
      if ('error' in feeResult) throw feeResult.error;
      const feeForCategory = feeResult.feeStructure;

      const appliedGstPercent = feeForCategory.platformFee.gstPercentage !== undefined
        ? new Prisma.Decimal(feeForCategory.platformFee.gstPercentage.toString())
        : undefined;

      const appliedPlatformFeePercent = feeForCategory.platformFee.percentage !== undefined
        ? new Prisma.Decimal(feeForCategory.platformFee.percentage.toString())
        : undefined;

      const appliedRazorpayGstPercent = feeForCategory.processingFees.razorpayFeeGstPercentage !== undefined
        ? new Prisma.Decimal(feeForCategory.processingFees.razorpayFeeGstPercentage.toString())
        : undefined;

      const bookingOrderIdColumn =
        typeof metadata.bookingOrderId === 'string' && metadata.bookingOrderId.trim()
          ? metadata.bookingOrderId.trim()
          : null;
      const isFreeOrder = finalChargeAmount.isZero();

      const existingEscrowForOrder = await findEscrowByRazorpayOrderId(razorpayOrder.id);
      if (existingEscrowForOrder) {
        logger.warn('[escrowService] duplicate escrow creation skipped for existing razorpay order', {
          escrowId: existingEscrowForOrder.escrowId,
          razorpayOrderId: razorpayOrder.id,
          taskId,
          posterUid,
        });

        const mappedOrder = await prisma.paymentOrderIdempotency.findFirst({
          where: { razorpayOrderId: razorpayOrder.id },
        });

        return {
          success: true,
          escrow: await convertPostgresEscrowToFrontendFormat(existingEscrowForOrder),
          order: mappedOrder?.orderPayload ?? razorpayOrder,
          isFree: isFreeOrder,
        };
      }

      // Create escrow in Postgres (all data - financial + metadata)
      const escrowRecordStartedAt = Date.now();
      const postgresEscrow = await prisma.escrow.create({
        data: {
          escrowId,
          razorpayOrderId: razorpayOrder.id,
          taskId,
          applicationId: applicationId || null,
          posterUid,
          performerUid,
          bookingOrderId: bookingOrderIdColumn,
          amount: amountDecimal,
          currency,
          amountInRupees: amountInRupeesDecimal,
          taskAmount: taskAmountDecimal,
          status: isFreeOrder ? 'held' : 'pending',
          paymentStatus: isFreeOrder ? 'captured' : 'pending',
          heldAt: isFreeOrder ? new Date() : null,
          autoReleaseDate: autoReleaseDate,
          razorpayOrderData: sanitizedOrderData as any, // Store sanitized data in JSONB
          metadata: escrowMetadata as any, // JSONB: snapshot + client fields
          taskCategory: pickCategoryFeeConfigKey(categoryFeeKey, taskCategory) ?? null,
          appliedGstPercent: appliedGstPercent ?? null,
          appliedPlatformFeePercent: appliedPlatformFeePercent ?? null,
          appliedRazorpayGstPercent: appliedRazorpayGstPercent ?? null,
        },
      }).catch(async (error: any) => {
        if (error?.code !== 'P2002') throw error;

        const existing = await findEscrowByRazorpayOrderId(razorpayOrder.id);
        if (!existing) throw error;

        logger.warn('[escrowService] unique razorpayOrderId conflict resolved by reusing existing escrow', {
          razorpayOrderId: razorpayOrder.id,
          taskId,
          escrowId: existing.escrowId,
        });

        return existing;
      });
      timings.escrowRecordCreateMs = Date.now() - escrowRecordStartedAt;

      if (isFreeOrder && couponRedemptionId) {
        try {
          await CouponClient.confirm(couponRedemptionId);
          logger.info('Confirmed coupon redemption for free booking order', {
            couponRedemptionId,
            couponCode: couponCodeApplied,
            bookingOrderId: bookingOrderIdColumn,
          });
        } catch (confErr: any) {
          logger.warn('Failed to confirm coupon redemption on free order', {
            couponRedemptionId,
            error: confErr?.message,
          });
        }
      }

      // These records depend on the created escrow but not on each other.
      const ledgerStartedAt = Date.now();
      const ledgerPromise = createLedgerEntry({
        escrowId: postgresEscrow.id,
        type: 'escrow',
        amount: amountInRupeesDecimal,
        balanceBefore: new Prisma.Decimal('0.00'),
        balanceAfter: amountInRupeesDecimal,
        description: `Escrow created for task ${taskId}`,
        metadata: {
          escrowId,
          razorpayOrderId: razorpayOrder.id,
          taskId,
        },
      });
      const auditStartedAt = Date.now();
      const auditPromise = logEscrowCreated({
        escrowId: postgresEscrow.id,
        razorpayOrderId: razorpayOrder.id,
        taskId,
        posterUid,
        amountInRupees: amountInRupeesDecimal.toString(),
        actorId: posterUid,
      });
      await Promise.all([ledgerPromise, auditPromise]);
      timings.ledgerCreateMs = Date.now() - ledgerStartedAt;
      timings.auditLogMs = Date.now() - auditStartedAt;

      logger.info('✅ Escrow created (Postgres only)', {
        escrowId,
        taskId,
        razorpayOrderId: razorpayOrder.id,
        bookingOrderId: bookingOrderIdColumn,
        bookingMode: (metadata as Record<string, unknown>)?.bookingMode,
        amount,
      });

      // Convert to frontend format for backward compatibility
      const responseFormatStartedAt = Date.now();
      const escrowForFrontend = await convertPostgresEscrowToFrontendFormat(postgresEscrow);
      timings.responseFormatMs = Date.now() - responseFormatStartedAt;
      logInitiationTiming('completed');

      return {
        success: true,
        escrow: escrowForFrontend,
        order: razorpayOrder,
        isFree: isFreeOrder,
      };
    } catch (error: any) {
      logger.error('❌ Error creating escrow:', error);
      if (couponRedemptionId) {
        await CouponClient.cancel(couponRedemptionId);
      }
      throw error;
    }
  } catch (error: any) {
    logInitiationTiming('failed', error?.message || 'Unknown error');
    logger.error('❌ Error creating escrow:', error);
    return { success: false, error: error.message || 'Failed to create escrow' };
  }
}

/**
 * Create escrow for Book Now — payment before helper assignment (no performer yet).
 */
export async function createBookingEscrow(params: {
  taskId: string;
  bookingOrderId: string;
  idempotencyKey: string;
  posterUid: string;
  amount: number;
  taskAmount?: number;
  currency?: string;
  taskCategory?: string;
  metadata?: Record<string, any>;
  authenticatedUid?: string | null;
}): Promise<{ success: boolean; escrow?: any; order?: any; error?: string }> {
  const {
    taskId,
    bookingOrderId,
    idempotencyKey,
    posterUid,
    amount,
    taskAmount,
    currency = 'INR',
    taskCategory,
    metadata = {},
    authenticatedUid,
  } = params;

  if (!bookingOrderId?.trim()) {
    return { success: false, error: 'bookingOrderId is required' };
  }
  if (!idempotencyKey?.trim()) {
    return { success: false, error: 'idempotencyKey is required' };
  }

  const existingEscrow = await findEscrowByBookingOrderId(bookingOrderId);
  if (existingEscrow) {
    const mappedOrder = await prisma.paymentOrderIdempotency.findFirst({
      where: { razorpayOrderId: existingEscrow.razorpayOrderId },
    });
    if (!mappedOrder) {
      return {
        success: false,
        error: 'Existing booking payment needs reconciliation; no replacement order was created',
      };
    }
    return {
      success: true,
      escrow: await convertPostgresEscrowToFrontendFormat(existingEscrow),
      order: mappedOrder.orderPayload,
    };
  }

  return createEscrow({
    taskId,
    posterUid,
    performerUid: 'pending_assignment',
    amount,
    taskAmount,
    currency,
    taskCategory,
    metadata: {
      ...metadata,
      bookingMode: 'book_now',
      bookingOrderId,
      idempotencyKey,
    },
    authenticatedUid,
    idempotencyKey,
  });
}

async function validateExistingOperationsBookingPayment(params: {
  posterUid: string;
  amount?: number;
  bookingOrderId: string;
  orderId: string;
  paymentId: string;
  allowedTaskIds: string[];
}): Promise<{
  success: boolean;
  escrow?: NonNullable<Awaited<ReturnType<typeof prisma.escrow.findFirst>>>;
  reusableTransaction?: boolean;
  error?: string;
}> {
  const allowedTaskIds = [
    ...params.allowedTaskIds,
    `booknow-pending-${params.bookingOrderId}`,
  ];
  const [existingPaymentEscrow, existingTransactions, existingOrderEscrow] = await Promise.all([
    prisma.escrow.findFirst({ where: { razorpayPaymentId: params.paymentId } }),
    prisma.transaction.findMany({
      where: {
        OR: [
          { razorpayPaymentId: params.paymentId },
          { razorpayOrderId: params.orderId },
        ],
      },
      select: {
        userId: true,
        taskId: true,
        razorpayOrderId: true,
        razorpayPaymentId: true,
        amount: true,
        status: true,
      },
    }),
    prisma.escrow.findFirst({
      where: { razorpayOrderId: params.orderId },
      select: { id: true },
    }),
  ]);
  const reusableTransaction =
    existingTransactions.length === 1 &&
    isReusableOperationsBookingTransaction({
      transaction: {
        ...existingTransactions[0],
        taskId: existingTransactions[0].taskId || null,
        amount: Number(existingTransactions[0].amount),
      },
      posterUid: params.posterUid,
      amount: params.amount,
      orderId: params.orderId,
      paymentId: params.paymentId,
      allowedTaskIds,
    });

  if (existingPaymentEscrow) {
    const paymentData =
      existingPaymentEscrow.razorpayPaymentData &&
      typeof existingPaymentEscrow.razorpayPaymentData === 'object' &&
      !Array.isArray(existingPaymentEscrow.razorpayPaymentData)
        ? (existingPaymentEscrow.razorpayPaymentData as Record<string, unknown>)
        : {};
    const refundedAmount =
      paymentData.amount_refunded == null
        ? 0
        : Number(paymentData.amount_refunded);
    const reusableEscrow = isReusableOperationsBookingEscrow({
      escrow: {
        posterUid: existingPaymentEscrow.posterUid,
        paymentStatus: existingPaymentEscrow.paymentStatus,
        status: existingPaymentEscrow.status,
        refundedAt: existingPaymentEscrow.refundedAt,
        currency: existingPaymentEscrow.currency,
        amountInPaise: existingPaymentEscrow.amount.toNumber(),
        razorpayOrderId: existingPaymentEscrow.razorpayOrderId,
        razorpayPaymentId: existingPaymentEscrow.razorpayPaymentId,
        refundedAmountInPaise: Number.isFinite(refundedAmount)
          ? refundedAmount
          : Number.POSITIVE_INFINITY,
        bookingOrderId: existingPaymentEscrow.bookingOrderId,
        taskId: existingPaymentEscrow.taskId,
      },
      posterUid: params.posterUid,
      amountInPaise:
        params.amount === undefined ? undefined : Math.round(params.amount * 100),
      bookingOrderId: params.bookingOrderId,
      allowedTaskIds,
      orderId: params.orderId,
      paymentId: params.paymentId,
    });
    if (
      !reusableEscrow ||
      (existingOrderEscrow && existingOrderEscrow.id !== existingPaymentEscrow.id)
    ) {
      return {
        success: false,
        error: 'This payment is already linked to an escrow for another order, customer, amount, task, or booking',
      };
    }
  } else if (existingOrderEscrow) {
    return {
      success: false,
      error: 'This Razorpay order is already linked to another booking',
    };
  }

  if (existingTransactions.length > 0 && !reusableTransaction) {
    return {
      success: false,
      error: 'This payment is already linked to another transaction',
    };
  }

  return {
    success: true,
    escrow: existingPaymentEscrow || undefined,
    reusableTransaction,
  };
}

export async function verifyCapturedBookingPayment(params: {
  bookingOrderId: string;
  posterUid: string;
  amount: number;
  verifyAmount?: boolean;
  razorpayPaymentId: string;
  allowedTaskIds?: string[];
  expectedCustomerEmail?: string;
  expectedCustomerPhone?: string;
}): Promise<{
  success: boolean;
  payment?: { id: string; orderId: string; amount: number; currency: string };
  error?: string;
}> {
  const paymentId = String(params.razorpayPaymentId || '').trim();
  const posterUid = String(params.posterUid || '').trim();
  const bookingOrderId = String(params.bookingOrderId || '').trim();
  if (!paymentId || !posterUid || !bookingOrderId) {
    return { success: false, error: 'Payment ID, customer, and booking order are required' };
  }
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    return { success: false, error: 'Booking amount must be greater than zero' };
  }

  const paymentEnvironment = await resolvePaymentEnvironment(posterUid);
  const paymentResult = await getPaymentDetails(paymentId, paymentEnvironment);
  if (!paymentResult.success) {
    return { success: false, error: paymentResult.error || 'Could not verify Razorpay payment' };
  }
  const payment = paymentResult.payment as Record<string, any>;
  const orderId = String(payment.order_id || '').trim();
  if (
    String(payment.status || '').toLowerCase() !== 'captured' ||
    payment.captured !== true ||
    !orderId ||
    String(payment.currency || '').toUpperCase() !== 'INR' ||
    Number(payment.amount_refunded || 0) > 0
  ) {
    return {
      success: false,
      error: 'Payment must be captured in full and paid in INR',
    };
  }
  if (
    params.verifyAmount !== false &&
    Number(payment.amount) !== Math.round(params.amount * 100)
  ) {
    return {
      success: false,
      error: `Captured payment ₹${(Number(payment.amount) / 100).toFixed(2)} does not match booking total ₹${params.amount.toFixed(2)}`,
    };
  }

  const notes =
    payment.notes && typeof payment.notes === 'object'
      ? (payment.notes as Record<string, unknown>)
      : {};
  const notedCustomerUid = String(
    notes.posterUid || notes.customerUid || notes.userId || '',
  ).trim();
  const expectedEmail = String(params.expectedCustomerEmail || '').trim().toLowerCase();
  const expectedPhone = String(params.expectedCustomerPhone || '').replace(/\D/g, '');
  const paymentEmail = String(payment.email || '').trim().toLowerCase();
  const paymentPhone = String(payment.contact || '').replace(/\D/g, '');
  const phoneMatches =
    expectedPhone.length >= 10 &&
    paymentPhone.length >= 10 &&
    expectedPhone.slice(-10) === paymentPhone.slice(-10);
  const identityMatches =
    (notedCustomerUid ? notedCustomerUid === posterUid : false) ||
    (expectedEmail && paymentEmail ? expectedEmail === paymentEmail : false) ||
    phoneMatches;
  if ((notedCustomerUid && notedCustomerUid !== posterUid) || !identityMatches) {
    return { success: false, error: 'Payment details do not match the selected customer' };
  }

  const existingOrder = await findEscrowByBookingOrderId(bookingOrderId);
  if (existingOrder) {
    if (
      existingOrder.razorpayPaymentId !== paymentId &&
      (existingOrder.razorpayPaymentId ||
        existingOrder.razorpayOrderId !== orderId ||
        existingOrder.paymentStatus !== 'pending')
    ) {
      return { success: false, error: 'This booking already has a different payment linked' };
    }
    return {
      success: true,
      payment: {
        id: paymentId,
        orderId,
        amount: Number(payment.amount),
        currency: String(payment.currency),
      },
    };
  }

  const existingLinkCheck = await validateExistingOperationsBookingPayment({
    posterUid,
    amount: params.verifyAmount === false ? undefined : params.amount,
    bookingOrderId,
    orderId,
    paymentId,
    allowedTaskIds: params.allowedTaskIds || [],
  });
  if (!existingLinkCheck.success) {
    return { success: false, error: existingLinkCheck.error };
  }

  return {
    success: true,
    payment: {
      id: paymentId,
      orderId,
      amount: Number(payment.amount),
      currency: String(payment.currency),
    },
  };
}

export async function createBookingEscrowFromCapturedPayment(params: {
  taskId: string;
  bookingOrderId: string;
  posterUid: string;
  amount: number;
  verifyAmount?: boolean;
  allowedTaskIds?: string[];
  taskAmount?: number;
  taskCategory?: string;
  metadata?: Record<string, any>;
  razorpayPaymentId: string;
  expectedCustomerEmail?: string;
  expectedCustomerPhone?: string;
}): Promise<{ success: boolean; escrow?: any; payment?: any; error?: string }> {
  const paymentId = String(params.razorpayPaymentId || '').trim();
  const posterUid = String(params.posterUid || '').trim();
  const bookingOrderId = String(params.bookingOrderId || '').trim();
  if (!paymentId || !posterUid || !bookingOrderId) {
    return { success: false, error: 'Payment ID, customer, and booking order are required' };
  }
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    return { success: false, error: 'Booking amount must be greater than zero' };
  }

  const paymentEnvironment = await resolvePaymentEnvironment(posterUid);
  const paymentResult = await getPaymentDetails(paymentId, paymentEnvironment);
  if (!paymentResult.success) {
    return { success: false, error: paymentResult.error || 'Could not verify Razorpay payment' };
  }

  const payment = paymentResult.payment as Record<string, any>;
  const orderId = String(payment.order_id || '').trim();
  const expectedAmountPaise =
    params.verifyAmount === false
      ? Number(payment.amount)
      : Math.round(params.amount * 100);
  if (
    String(payment.status || '').toLowerCase() !== 'captured' ||
    payment.captured !== true ||
    !orderId ||
    String(payment.currency || '').toUpperCase() !== 'INR' ||
    Number(payment.amount_refunded || 0) > 0
  ) {
    return {
      success: false,
      error: 'Payment must be captured in full and paid in INR',
    };
  }
  if (
    params.verifyAmount !== false &&
    Number(payment.amount) !== expectedAmountPaise
  ) {
    return {
      success: false,
      error: `Captured payment ₹${(Number(payment.amount) / 100).toFixed(2)} does not match booking total ₹${params.amount.toFixed(2)}`,
    };
  }

  const notes =
    payment.notes && typeof payment.notes === 'object'
      ? (payment.notes as Record<string, unknown>)
      : {};
  const notedCustomerUid = String(
    notes.posterUid || notes.customerUid || notes.userId || '',
  ).trim();
  const expectedEmail = String(params.expectedCustomerEmail || '').trim().toLowerCase();
  const expectedPhone = String(params.expectedCustomerPhone || '').replace(/\D/g, '');
  const paymentEmail = String(payment.email || '').trim().toLowerCase();
  const paymentPhone = String(payment.contact || '').replace(/\D/g, '');
  const phoneMatches =
    expectedPhone.length >= 10 &&
    paymentPhone.length >= 10 &&
    expectedPhone.slice(-10) === paymentPhone.slice(-10);
  const identityMatches =
    (notedCustomerUid ? notedCustomerUid === posterUid : false) ||
    (expectedEmail && paymentEmail ? expectedEmail === paymentEmail : false) ||
    phoneMatches;
  if ((notedCustomerUid && notedCustomerUid !== posterUid) || !identityMatches) {
    return {
      success: false,
      error: 'Payment details do not match the selected customer',
    };
  }

  const existingOrder = await findEscrowByBookingOrderId(bookingOrderId);
  if (existingOrder) {
    if (existingOrder.razorpayPaymentId !== paymentId) {
      if (
        existingOrder.razorpayPaymentId ||
        existingOrder.razorpayOrderId !== orderId ||
        existingOrder.paymentStatus !== 'pending'
      ) {
        return { success: false, error: 'This booking already has a different payment linked' };
      }
      const captured = await updateEscrowOnPaymentCapture(
        orderId,
        paymentId,
        'captured',
        payment,
      );
      if (!captured.success || !captured.escrow) {
        return {
          success: false,
          error: captured.error || 'Payment was verified but could not be linked to the booking',
        };
      }
      return {
        success: true,
        escrow: await convertPostgresEscrowToFrontendFormat(captured.escrow),
        payment,
      };
    }
    return {
      success: true,
      escrow: await convertPostgresEscrowToFrontendFormat(existingOrder),
      payment,
    };
  }

  const existingLinkCheck = await validateExistingOperationsBookingPayment({
    posterUid,
    amount: params.verifyAmount === false ? undefined : params.amount,
    bookingOrderId,
    orderId,
    paymentId,
    allowedTaskIds: params.allowedTaskIds || [],
  });
  if (!existingLinkCheck.success) {
    return { success: false, error: existingLinkCheck.error };
  }
  if (existingLinkCheck.escrow) {
    const linked = await linkRealTaskIdToBookingEscrow({
      escrowId: existingLinkCheck.escrow.escrowId,
      taskId: params.taskId,
      bookingOrderId,
      expectedCurrentTaskId: existingLinkCheck.escrow.taskId,
    });
    if (!linked.success || !linked.escrow) {
      return {
        success: false,
        error: linked.error || 'Existing captured escrow could not be linked to this booking',
      };
    }
    return { success: true, escrow: linked.escrow, payment };
  }

  const result = await createEscrow({
    taskId: params.taskId,
    posterUid,
    performerUid: 'pending_assignment',
    amount:
      params.verifyAmount === false
        ? expectedAmountPaise / 100
        : params.amount,
    taskAmount: params.taskAmount,
    currency: 'INR',
    taskCategory: params.taskCategory,
    metadata: {
      ...(params.metadata || {}),
      bookingMode: 'book_now',
      bookingOrderId,
      paymentEnvironment,
      operationsCreated: true,
    },
    authenticatedUid: posterUid,
    idempotencyKey: `ops_${paymentId}`,
    preCapturedPayment: {
      id: paymentId,
      order_id: orderId,
      amount: expectedAmountPaise,
      currency: 'INR',
      paymentEnvironment,
    },
  });
  if (!result.success || !result.escrow) {
    return { success: false, error: result.error || 'Failed to create booking escrow' };
  }

  const captured = await updateEscrowOnPaymentCapture(
    orderId,
    paymentId,
    'captured',
    payment,
  );
  if (!captured.success || !captured.escrow) {
    return {
      success: false,
      error: captured.error || 'Payment was verified but could not be linked to the booking',
    };
  }
  if (existingLinkCheck.reusableTransaction) {
    await prisma.transaction.updateMany({
      where: {
        razorpayPaymentId: paymentId,
        razorpayOrderId: orderId,
        userId: posterUid,
      },
      data: { taskId: params.taskId },
    });
  }

  return {
    success: true,
    escrow: await convertPostgresEscrowToFrontendFormat(captured.escrow),
    payment,
  };
}

/**
 * Attach performer after ops assigns helper to a Book Now order.
 */
export async function attachPerformerToEscrow(params: {
  escrowId: string;
  performerUid: string;
  applicationId?: string;
}): Promise<{ success: boolean; escrow?: any; error?: string }> {
  const { escrowId, performerUid, applicationId } = params;

  if (!escrowId?.trim() || !performerUid?.trim()) {
    return { success: false, error: 'escrowId and performerUid are required' };
  }

  if (!(await ensurePostgresReady())) {
    return { success: false, error: 'Postgres not connected' };
  }

  try {
    let targetPrisma = prisma;
    let existing = await prisma.escrow.findFirst({
      where: {
        OR: [{ escrowId }, { id: escrowId }],
      },
    });

    if (!existing && prismaDev) {
      existing = await prismaDev.escrow.findFirst({
        where: {
          OR: [{ escrowId }, { id: escrowId }],
        },
      });
      if (existing) {
        targetPrisma = prismaDev;
      }
    }

    if (!existing) {
      return { success: false, error: 'Escrow not found' };
    }

    if (!isBookNowEscrowRecord(existing)) {
      return { success: false, error: 'Escrow is not a Book Now booking' };
    }

    const pendingPerformer =
      !existing.performerUid || existing.performerUid === 'pending_assignment';
    if (!pendingPerformer && existing.performerUid !== performerUid) {
      logger.warn('Overwriting performer on book-now escrow', {
        escrowId,
        oldPerformerUid: existing.performerUid,
        newPerformerUid: performerUid,
      });
    }

    const metadata =
      existing.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
        ? { ...(existing.metadata as Record<string, unknown>) }
        : {};

    const updated = await targetPrisma.escrow.update({
      where: { id: existing.id },
      data: {
        performerUid,
        applicationId: applicationId || existing.applicationId,
        metadata: {
          ...metadata,
          performerAttachedAt: new Date().toISOString(),
        } as any,
      },
    });

    logger.info('Performer attached to book-now escrow', {
      escrowId: updated.escrowId,
      bookingOrderId: resolveEscrowBookingOrderId(updated),
      performerUid,
    });

    const escrowForFrontend = await convertPostgresEscrowToFrontendFormat(updated);
    return { success: true, escrow: escrowForFrontend };
  } catch (error: any) {
    logger.error('Failed to attach performer to escrow', {
      escrowId,
      performerUid,
      error: error?.message,
    });
    return { success: false, error: error.message || 'Failed to attach performer' };
  }
}

export async function resetPerformerOnEscrow(escrowId: string): Promise<{ success: boolean; error?: string }> {
  if (!escrowId?.trim()) {
    return { success: false, error: 'escrowId is required' };
  }

  try {
    let targetPrisma = prisma;
    let existing = await prisma.escrow.findFirst({
      where: { OR: [{ escrowId }, { id: escrowId }] },
    });

    if (!existing && prismaDev) {
      existing = await prismaDev.escrow.findFirst({
        where: { OR: [{ escrowId }, { id: escrowId }] },
      });
      if (existing) targetPrisma = prismaDev;
    }

    if (!existing) {
      return { success: false, error: 'Escrow not found' };
    }

    await targetPrisma.escrow.update({
      where: { id: existing.id },
      data: { performerUid: 'pending_assignment' },
    });

    logger.info('Performer reset on escrow', { escrowId });
    return { success: true };
  } catch (error: any) {
    logger.error('Failed to reset performer on escrow', { escrowId, error: error?.message });
    return { success: false, error: error.message || 'Failed to reset performer' };
  }
}

/**
 * Move recurring per-visit escrow from one visitId to the next when a paid visit is rescheduled.
 */
export async function reassignRecurringVisitEscrow(params: {
  escrowId: string;
  taskId: string;
  fromVisitId: string;
  toVisitId: string;
}): Promise<{ success: boolean; escrow?: any; error?: string }> {
  const { escrowId, taskId, fromVisitId, toVisitId } = params;

  const trimmedEscrowId = escrowId?.trim();
  const trimmedTaskId = taskId?.trim();
  const trimmedFromVisitId = fromVisitId?.trim();
  const trimmedToVisitId = toVisitId?.trim();

  if (!trimmedEscrowId || !trimmedTaskId || !trimmedFromVisitId || !trimmedToVisitId) {
    return {
      success: false,
      error: 'escrowId, taskId, fromVisitId, and toVisitId are required',
    };
  }

  if (trimmedFromVisitId === trimmedToVisitId) {
    logger.info('Reassign recurring visit: from and to match — will verify escrow after load', {
      escrowId: trimmedEscrowId,
      taskId: trimmedTaskId,
      visitId: trimmedFromVisitId,
    });
  }

  if (!(await ensurePostgresReady())) {
    return { success: false, error: 'Postgres not connected' };
  }

  try {
    const existing = await prisma.escrow.findFirst({
      where: {
        OR: [{ escrowId: trimmedEscrowId }, { id: trimmedEscrowId }],
      },
    });

    if (!existing) {
      return { success: false, error: 'Escrow not found' };
    }

    if (String(existing.taskId || '').trim() !== trimmedTaskId) {
      return { success: false, error: 'Escrow does not belong to this task' };
    }

    const metadata =
      existing.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
        ? { ...(existing.metadata as Record<string, unknown>) }
        : {};

    const currentVisitId =
      typeof metadata.visitId === 'string' ? metadata.visitId.trim() : '';
    const reassignedFromVisitId = currentVisitId || trimmedFromVisitId;
    const movesPayment = currentVisitId !== trimmedToVisitId && trimmedFromVisitId !== trimmedToVisitId;

    // Tagging a paid escrow with its own visit is allowed for any paid escrow; moving it to
    // another visit requires a payment that is still held (not released, refunded or failed).
    const eligible = movesPayment ? isEscrowActiveHeldRecord(existing) : isEscrowPaidRecord(existing);
    if (!eligible) {
      logger.warn('Reassign recurring visit rejected: escrow payment is not active', {
        escrowId: trimmedEscrowId,
        taskId: trimmedTaskId,
        status: existing.status,
        paymentStatus: existing.paymentStatus,
        fromVisitId: trimmedFromVisitId,
        toVisitId: trimmedToVisitId,
      });
      return {
        success: false,
        error: `Escrow payment is not held. Current status: ${existing.status}`,
      };
    }

    if (currentVisitId !== trimmedToVisitId) {
      const targetPayments = await prisma.escrow.findMany({
        where: {
          taskId: trimmedTaskId,
          id: { not: existing.id },
          metadata: { path: ['visitId'], equals: trimmedToVisitId },
        },
      });
      const targetActive = targetPayments.find((row) => isEscrowActiveHeldRecord(row));
      if (targetActive) {
        logger.warn('Reassign recurring visit rejected: target visit already has an active payment', {
          escrowId: trimmedEscrowId,
          taskId: trimmedTaskId,
          toVisitId: trimmedToVisitId,
          targetEscrowId: targetActive.escrowId,
        });
        return { success: false, error: 'Target visit already has an active payment' };
      }
    }
    if (
      currentVisitId &&
      currentVisitId !== trimmedFromVisitId &&
      currentVisitId !== trimmedToVisitId
    ) {
      logger.warn('Reassign recurring visit rejected: escrow was paid for a different visit', {
        escrowId: trimmedEscrowId,
        taskId: trimmedTaskId,
        metadataVisitId: currentVisitId,
        requestedFromVisitId: trimmedFromVisitId,
        toVisitId: trimmedToVisitId,
      });
      return {
        success: false,
        error: 'Escrow belongs to a different visit',
      };
    }

    // Conditional on the row that was validated: a concurrent re-tag either already did this
    // move (idempotent success) or changed the escrow (rejected, caller re-reads).
    const writeVisitTag = async (
      nextMetadata: Record<string, unknown>,
    ): Promise<{ ok: true; escrow: typeof existing } | { ok: false; error: string }> => {
      const result = await prisma.escrow.updateMany({
        where: { id: existing.id, updatedAt: existing.updatedAt },
        data: { metadata: nextMetadata as any },
      });
      const latest = await prisma.escrow.findUnique({ where: { id: existing.id } });
      if (!latest) return { ok: false, error: 'Escrow not found' };
      if (result.count === 0) {
        const latestVisitId = String((latest.metadata as Record<string, unknown> | null)?.visitId || '').trim();
        if (latestVisitId !== trimmedToVisitId) {
          return { ok: false, error: 'Escrow changed while reassigning; please retry' };
        }
      }
      return { ok: true, escrow: latest };
    };

    if (trimmedFromVisitId === trimmedToVisitId || currentVisitId === trimmedToVisitId) {
      if (currentVisitId !== trimmedToVisitId) {
        const written = await writeVisitTag({
          ...metadata,
          visitId: trimmedToVisitId,
          recurringVisitReassignedFrom: reassignedFromVisitId || undefined,
          recurringVisitReassignedAt: new Date().toISOString(),
        });
        if (!written.ok) return { success: false, error: written.error };
        const updated = written.escrow;

        logger.info('Reassign recurring visit: bound missing visitId metadata to target visit', {
          escrowId: updated.escrowId,
          taskId: trimmedTaskId,
          visitId: trimmedToVisitId,
        });

        const escrowForFrontend = await convertPostgresEscrowToFrontendFormat(updated);
        return { success: true, escrow: escrowForFrontend };
      }

      logger.info('Reassign recurring visit: payment already on target visit — no-op', {
        escrowId: trimmedEscrowId,
        taskId: trimmedTaskId,
        visitId: trimmedToVisitId,
      });
      const escrowForFrontend = await convertPostgresEscrowToFrontendFormat(existing);
      return { success: true, escrow: escrowForFrontend };
    }

    const written = await writeVisitTag({
      ...metadata,
      visitId: trimmedToVisitId,
      recurringVisitReassignedFrom: reassignedFromVisitId,
      recurringVisitReassignedAt: new Date().toISOString(),
    });
    if (!written.ok) return { success: false, error: written.error };
    const updated = written.escrow;

    logger.info('Reassigned recurring visit escrow to next visit', {
      escrowId: updated.escrowId,
      taskId: trimmedTaskId,
      fromVisitId: trimmedFromVisitId,
      toVisitId: trimmedToVisitId,
    });

    const escrowForFrontend = await convertPostgresEscrowToFrontendFormat(updated);
    return { success: true, escrow: escrowForFrontend };
  } catch (error: any) {
    logger.error('Failed to reassign recurring visit escrow', {
      escrowId,
      taskId,
      fromVisitId,
      toVisitId,
      error: error?.message,
    });
    return { success: false, error: error.message || 'Failed to reassign visit escrow' };
  }
}

/**
 * Rebuild a missing Escrow row from Razorpay order notes (legacy race when Postgres was not ready).
 */
async function recoverEscrowFromRazorpayOrder(razorpayOrderId: string) {
  const orderResult = await getOrderDetails(razorpayOrderId);
  if (!orderResult.success || !orderResult.order) {
    return null;
  }

  const order = orderResult.order as Record<string, unknown>;
  const notes = (order.notes as Record<string, unknown>) || {};
  const taskId = String(notes.taskId || '').trim();
  const posterUid = String(notes.posterUid || '').trim();
  if (!taskId || !posterUid) {
    return null;
  }

  const performerUid = String(notes.performerUid || 'pending_assignment').trim() || 'pending_assignment';
  const applicationId = String(notes.applicationId || '').trim() || null;
  const bookingOrderId = String(notes.bookingOrderId || '').trim() || null;
  const amountPaise = Number(order.amount);
  if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
    return null;
  }

  const amountInRupees = new Prisma.Decimal((amountPaise / 100).toFixed(2));
  const originalAmount = Number(notes.originalAmountRupees);
  const taskAmountDecimal = Number.isFinite(originalAmount) && originalAmount > 0
    ? new Prisma.Decimal(originalAmount.toFixed(2))
    : amountInRupees;

  const escrowMetadata = buildEscrowMetadataSnapshot(
    {
      ...notes,
      recoveredFromRazorpayOrder: true,
      recoveredAt: new Date().toISOString(),
    } as Record<string, unknown>,
    {
      taskCategory:
        typeof notes.taskCategory === 'string' ? notes.taskCategory : null,
    },
  );

  const escrowId = generateEscrowId();
  const sanitizedOrderData = sanitizeRazorpayOrderData(order);

  const recovered = await prisma.escrow.create({
    data: {
      escrowId,
      razorpayOrderId,
      taskId,
      applicationId,
      posterUid,
      performerUid,
      bookingOrderId,
      amount: new Prisma.Decimal(amountPaise.toString()),
      currency: String(order.currency || 'INR'),
      amountInRupees,
      taskAmount: taskAmountDecimal,
      status: 'pending',
      razorpayOrderData: sanitizedOrderData as any,
      metadata: escrowMetadata as any,
      taskCategory:
        typeof notes.taskCategory === 'string' ? notes.taskCategory : null,
    },
  });

  await createLedgerEntry({
    escrowId: recovered.id,
    type: 'escrow',
    amount: amountInRupees,
    balanceBefore: new Prisma.Decimal('0.00'),
    balanceAfter: amountInRupees,
    description: `Escrow recovered for task ${taskId}`,
    metadata: { escrowId, razorpayOrderId, taskId, recovered: true },
  });

  logger.warn('Recovered missing escrow from Razorpay order', {
    escrowId: recovered.escrowId,
    razorpayOrderId,
    taskId,
    bookingOrderId,
  });

  return recovered;
}

function readCouponRedemptionIdFromEscrow(escrow: {
  metadata?: unknown;
}): string | null {
  const meta =
    escrow.metadata && typeof escrow.metadata === 'object'
      ? (escrow.metadata as Record<string, unknown>)
      : {};
  const id = String(meta.couponRedemptionId || '').trim();
  return id || null;
}

/**
 * Books the money of a duplicate visit capture (transaction + payment ledger entry) so its refund
 * balances, without any of the bound-payment side effects. Safe to repeat.
 */
async function recordDuplicateVisitCapture(
  escrow: any,
  razorpayOrderId: string,
  razorpayPaymentId: string,
  sanitizedPaymentData: unknown,
): Promise<void> {
  if (razorpayPaymentId && razorpayPaymentId !== 'unknown') {
    const metadata = sanitizedPaymentData ? { payment: sanitizedPaymentData as any } : undefined;
    await prisma.transaction.upsert({
      where: { razorpayPaymentId },
      create: {
        userId: escrow.posterUid,
        taskId: escrow.taskId,
        razorpayOrderId,
        razorpayPaymentId,
        amount: escrow.amountInRupees,
        currency: escrow.currency || 'INR',
        status: 'captured',
        metadata,
      },
      update: {},
    });
  }
  const paymentEntry = await prisma.ledger.findFirst({ where: { escrowId: escrow.id, type: 'payment' } });
  if (!paymentEntry) {
    const balance = (await getEscrowBalance(escrow.id)).balance || new Prisma.Decimal('0.00');
    await createLedgerEntry({
      escrowId: escrow.id,
      type: 'payment',
      amount: escrow.amountInRupees,
      balanceBefore: balance,
      balanceAfter: balance.add(escrow.amountInRupees),
      description: `Duplicate visit payment captured for escrow ${escrow.escrowId} (to be refunded)`,
      metadata: { razorpayPaymentId, razorpayOrderId, escrowId: escrow.escrowId, duplicateVisitPayment: true },
    });
  }
}

export async function backfillCapturedPaymentDetails(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  razorpayPaymentData: unknown,
): Promise<void> {
  const sanitizedPaymentData = sanitizeRazorpayPaymentData(razorpayPaymentData);
  if (!sanitizedPaymentData) return;

  const escrowUpdate = await prisma.escrow.updateMany({
    where: {
      razorpayOrderId,
      razorpayPaymentId,
      paymentStatus: 'captured',
    },
    data: { razorpayPaymentData: sanitizedPaymentData as Prisma.InputJsonValue },
  });
  if (escrowUpdate.count === 0) return;

  const transaction = await prisma.transaction.findUnique({
    where: { razorpayPaymentId },
    select: { id: true, razorpayOrderId: true, status: true, metadata: true },
  });
  if (
    !transaction ||
    transaction.razorpayOrderId !== razorpayOrderId ||
    transaction.status !== 'captured'
  ) {
    return;
  }

  const existingMetadata =
    transaction.metadata &&
    typeof transaction.metadata === 'object' &&
    !Array.isArray(transaction.metadata)
      ? (transaction.metadata as Record<string, unknown>)
      : {};
  const metadata = {
    ...existingMetadata,
    payment: sanitizedPaymentData,
  } as Prisma.InputJsonValue;

  await prisma.transaction.updateMany({
    where: {
      id: transaction.id,
      razorpayOrderId,
      razorpayPaymentId,
      status: 'captured',
    },
    data: {
      paymentMethod: sanitizedPaymentData.method || undefined,
      metadata,
    },
  });
}

/**
 * Update escrow status when payment is captured
 * Now uses Postgres only
 */
export async function updateEscrowOnPaymentCapture(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  paymentStatus: 'authorized' | 'captured' | 'failed',
  razorpayPaymentData?: any, // Optional: Razorpay payment response
  options: {
    fastVerification?: boolean;
    captureAuthoritativelyVerified?: boolean;
  } = {},
): Promise<{
  success: boolean;
  escrow?: any;
  ignored?: boolean;
  /** Capture for a recurring visit that already had a bound payment; it is refunded, never held. */
  duplicate?: boolean;
  refundStatus?: DuplicateVisitRefundStatus;
  error?: string;
}> {
  try {
    if (!(await ensurePostgresReady())) {
      return { success: false, error: 'Postgres not connected' };
    }

    let postgresEscrow = await prisma.escrow.findUnique({
      where: { razorpayOrderId },
    });

    if (!postgresEscrow) {
      try {
        postgresEscrow = await recoverEscrowFromRazorpayOrder(razorpayOrderId);
      } catch (recoverError: any) {
        logger.error('Failed to recover escrow from Razorpay order', {
          razorpayOrderId,
          error: recoverError?.message,
        });
      }
    }

    if (!postgresEscrow) {
      return { success: false, error: 'Escrow not found' };
    }
    let existingEscrow = postgresEscrow;

    // Sanitize payment data if provided
    const sanitizedPaymentData = razorpayPaymentData 
      ? sanitizeRazorpayPaymentData(razorpayPaymentData)
      : null;
    if (paymentStatus === 'captured' && options.captureAuthoritativelyVerified) {
      const verifiedPayment =
        sanitizedPaymentData && typeof sanitizedPaymentData === 'object'
          ? sanitizedPaymentData as Record<string, unknown>
          : null;
      if (
        !verifiedPayment ||
        String(verifiedPayment.id || '').trim() !== razorpayPaymentId ||
        String(verifiedPayment.order_id || '').trim() !== razorpayOrderId ||
        String(verifiedPayment.status || '').toLowerCase() !== 'captured' ||
        verifiedPayment.captured !== true ||
        String(verifiedPayment.currency || '').toUpperCase() !== 'INR' ||
        String(postgresEscrow.currency || '').toUpperCase() !== 'INR' ||
        Number(verifiedPayment.amount) !== Number(postgresEscrow.amount) ||
        Number(verifiedPayment.amount_refunded || 0) !== 0
      ) {
        return {
          success: false,
          error: 'Captured payment could not be verified against this escrow',
        };
      }
    }

    // Recurring visit captures are bound (or rejected as duplicates) under the visit lock.
    const visitCaptureScope =
      paymentStatus === 'captured' ? recurringVisitCaptureScope(existingEscrow) : null;
    let recurringCaptureBound = false;
    if (visitCaptureScope) {
      const binding = await bindRecurringVisitCapture({
        escrowDbId: existingEscrow.id,
        scope: visitCaptureScope,
        razorpayPaymentId,
        razorpayPaymentData: sanitizedPaymentData,
      });
      if (binding.outcome === 'ignored') {
        logger.warn('Ignored recurring visit capture event', {
          escrowId: existingEscrow.escrowId,
          razorpayOrderId,
          razorpayPaymentId,
          currentStatus: binding.escrow.status,
          currentPaymentStatus: binding.escrow.paymentStatus,
          reason: binding.reason,
        });
        return { success: true, ignored: true, escrow: binding.escrow };
      }
      if (binding.outcome === 'duplicate') {
        await recordDuplicateVisitCapture(binding.escrow, razorpayOrderId, razorpayPaymentId, sanitizedPaymentData);
        const refund = await ensureDuplicateVisitPaymentRefund(binding.escrow.id);
        const latest = (await prisma.escrow.findUnique({ where: { id: binding.escrow.id } })) ?? binding.escrow;
        return {
          success: true,
          duplicate: true,
          refundStatus: refund.status,
          escrow: await convertPostgresEscrowToFrontendFormat(latest),
        };
      }
      const boundEscrow = binding.escrow as typeof existingEscrow;
      postgresEscrow = boundEscrow;
      existingEscrow = boundEscrow;
      recurringCaptureBound = binding.outcome === 'winner';
    }

    // Idempotency: repair the transaction, ledger, or callback if an earlier step failed.
    if (
      !recurringCaptureBound &&
      paymentStatus === 'captured' &&
      existingEscrow.paymentStatus === 'captured' &&
      existingEscrow.razorpayPaymentId === razorpayPaymentId
    ) {
      if (razorpayPaymentId && razorpayPaymentId !== 'unknown') {
        await ensureCapturedPaymentRecords({
          escrow: existingEscrow,
          razorpayOrderId,
          razorpayPaymentId,
          paymentData: sanitizedPaymentData as Record<string, unknown> | null,
        });
      }
      const bookingOrderId = resolveEscrowBookingOrderId(existingEscrow);
      if (bookingOrderId) {
        await enqueueBookNowPaymentCapturedCallback({
          bookingOrderId,
          escrowId: existingEscrow.escrowId,
          razorpayOrderId,
          taskId: existingEscrow.taskId,
          razorpayPaymentId,
        });
      }
      if (options.fastVerification) {
        void redeemCustomerCoinsOnEscrowCapture(postgresEscrow);
        const redemptionId = readCouponRedemptionIdFromEscrow(postgresEscrow);
        if (redemptionId) {
          void CouponClient.confirm(redemptionId);
        }
        return { success: true, escrow: { escrowId: postgresEscrow.escrowId } };
      }
      await redeemCustomerCoinsOnEscrowCapture(postgresEscrow);
      const redemptionId = readCouponRedemptionIdFromEscrow(postgresEscrow);
      if (redemptionId) {
        await CouponClient.confirm(redemptionId);
      }
      logger.info('ℹ️ Escrow payment already captured (idempotent)', {
        escrowId: postgresEscrow.escrowId,
        razorpayOrderId,
        razorpayPaymentId,
      });
      return { success: true, escrow: postgresEscrow };
    }

    let updateData: Record<string, any> = {};
    if (!recurringCaptureBound) {
    const transition = resolveEscrowPaymentTransition(existingEscrow, paymentStatus, razorpayPaymentId);
    if (!transition.apply) {
      logger.warn('Ignored stale escrow payment event', {
        escrowId: existingEscrow.escrowId,
        razorpayOrderId,
        razorpayPaymentId,
        event: paymentStatus,
        currentStatus: existingEscrow.status,
        currentPaymentStatus: existingEscrow.paymentStatus,
        reason: transition.reason,
      });
      return { success: true, ignored: true, escrow: existingEscrow };
    }

    updateData = {
      razorpayPaymentId,
      paymentStatus,
    };

    // Store sanitized payment data in JSONB
    if (sanitizedPaymentData) {
      updateData.razorpayPaymentData = sanitizedPaymentData as any;
    }

    if (paymentStatus === 'captured') {
      updateData.status = 'held';
      updateData.heldAt = new Date();
      // DO NOT set auto-release date here - it will be set when completion is approved
      // Auto-release should only happen after task completion approval, not when payment is captured
    } else if (paymentStatus === 'failed') {
      updateData.status = 'cancelled';
      updateData.errorMessage = (razorpayPaymentData as any)?.error_description || 'Payment failed';
      updateData.errorCode = (razorpayPaymentData as any)?.error_code || null;
    }

    // Conditional on the state that was validated, so a concurrent capture cannot be overwritten.
    const guarded = await prisma.escrow.updateMany({
      where: {
        id: postgresEscrow.id,
        status: existingEscrow.status,
        paymentStatus: existingEscrow.paymentStatus,
      },
      data: updateData,
    });
    if (guarded.count === 0) {
      const latest = await prisma.escrow.findUnique({ where: { id: postgresEscrow.id } });
      logger.warn('Ignored escrow payment event: escrow changed concurrently', {
        escrowId: existingEscrow.escrowId,
        razorpayOrderId,
        razorpayPaymentId,
        event: paymentStatus,
        currentStatus: latest?.status,
        currentPaymentStatus: latest?.paymentStatus,
      });
      return { success: true, ignored: true, escrow: latest ?? existingEscrow };
    }
    }

    let updatedEscrow = options.fastVerification
      ? { ...existingEscrow, ...(recurringCaptureBound ? {} : updateData) }
      : (await prisma.escrow.findUnique({ where: { id: postgresEscrow.id } }))!;

    if (paymentStatus === 'failed') {
      const couponRedemptionId = readCouponRedemptionIdFromEscrow(postgresEscrow);
      if (couponRedemptionId) {
        await CouponClient.cancel(couponRedemptionId);
      }
    }

    const shouldPersistTransaction =
      typeof razorpayPaymentId === 'string' &&
      razorpayPaymentId.trim().length > 0 &&
      razorpayPaymentId !== 'unknown';

    let paymentTransaction: { id: string } | null = null;
    if (shouldPersistTransaction) {
      const paymentMethod =
        sanitizedPaymentData &&
        typeof (sanitizedPaymentData as any).method === 'string'
          ? String((sanitizedPaymentData as any).method)
          : null;

      paymentTransaction = await prisma.transaction.upsert({
        where: { razorpayPaymentId },
        create: {
          userId: postgresEscrow.posterUid,
          taskId: postgresEscrow.taskId,
          razorpayOrderId,
          razorpayPaymentId,
          amount: updatedEscrow.amountInRupees,
          currency: updatedEscrow.currency || 'INR',
          status: paymentStatus,
          paymentMethod,
          metadata: sanitizedPaymentData ? { payment: sanitizedPaymentData } : undefined,
        },
        update: {
          razorpayOrderId,
          amount: updatedEscrow.amountInRupees,
          currency: updatedEscrow.currency || 'INR',
          status: paymentStatus,
          paymentMethod: paymentMethod ?? undefined,
          metadata: sanitizedPaymentData ? { payment: sanitizedPaymentData } : undefined,
        },
        select: { id: true },
      });
    }

    let capturedBookingCallbackError: unknown;
    let capturedBookingCallbackPromise: Promise<void> | undefined;
    let capturedBookingCallbackParams:
      | {
          bookingOrderId: string;
          escrowId: string;
          razorpayOrderId: string;
          taskId: string;
          razorpayPaymentId: string;
        }
      | undefined;
    const capturedBookingOrderId =
      paymentStatus === 'captured' ? resolveEscrowBookingOrderId(postgresEscrow) : null;
    if (capturedBookingOrderId) {
      capturedBookingCallbackParams = {
        bookingOrderId: capturedBookingOrderId,
        escrowId: postgresEscrow.escrowId,
        razorpayOrderId,
        taskId: postgresEscrow.taskId,
        razorpayPaymentId,
      };
    }

    // Create ledger entry for payment capture
    if (paymentStatus === 'captured') {
      const couponRedemptionId = readCouponRedemptionIdFromEscrow(updatedEscrow);
      if (couponRedemptionId) {
        if (options.fastVerification) {
          void CouponClient.confirm(couponRedemptionId);
        } else {
          await CouponClient.confirm(couponRedemptionId);
        }
      }

      if (!paymentTransaction?.id) {
        throw new Error('Payment transaction was not persisted for captured escrow');
      }
      await ensureCapturedPaymentRecords({
        escrow: updatedEscrow,
        razorpayOrderId,
        razorpayPaymentId,
        paymentData: sanitizedPaymentData as Record<string, unknown> | null,
      });
      if (capturedBookingCallbackParams) {
        capturedBookingCallbackPromise = enqueueBookNowPaymentCapturedCallback(
          capturedBookingCallbackParams,
        ).catch((error: unknown) => {
          capturedBookingCallbackError = error;
        });
      }

      // Update UserPaymentProfile cache for poster (payment made)
      const { updateUserPaymentProfile } = await import('./userPaymentProfileService');
      updateUserPaymentProfile(postgresEscrow.posterUid, {
        type: 'payment',
        amount: updatedEscrow.amountInRupees,
        escrowId: postgresEscrow.id,
      }).catch((error) => {
        logger.warn('Failed to update UserPaymentProfile for payment (non-critical):', error);
      });

      // Send payment received email/in-app to poster (non-blocking)
      logger.info('Email trigger: payment_received', {
        posterUid: postgresEscrow.posterUid,
        amount: updatedEscrow.amountInRupees.toString(),
        taskId: postgresEscrow.taskId,
        escrowId: postgresEscrow.escrowId,
      });

      (async () => {
        try {
          const amountStr = updatedEscrow.amountInRupees.toString();
          let notifyUid = String(postgresEscrow.posterUid || '');

          if (mongoose.connection.readyState === 1) {
            const Profile = mongoose.connection.collection('profiles');
            const posterProfile =
              (await Profile.findOne({ uid: postgresEscrow.posterUid })) ||
              (mongoose.isValidObjectId(postgresEscrow.posterUid)
                ? await Profile.findOne({ _id: new mongoose.Types.ObjectId(postgresEscrow.posterUid) })
                : null);

            if (posterProfile?.uid) {
              notifyUid = String(posterProfile.uid);
            }

            // In-app + push (Firebase uid so FCM tokens resolve)
            await notifyPaymentReceived({
              posterUid: notifyUid,
              amount: amountStr,
              taskTitle: getTaskDisplayTitleFromEscrow(postgresEscrow),
              taskId: postgresEscrow.taskId,
            });

            if (posterProfile?.email) {
              await EmailServiceClient.sendPaymentReceived(
                posterProfile.email,
                posterProfile.name || 'User',
                {
                  amount: Number(amountStr),
                  taskTitle: getTaskDisplayTitleFromEscrow(postgresEscrow),
                  transactionId: razorpayPaymentId,
                  paymentDate: new Date().toLocaleString(),
                  isEscrow: true
                },
                notifyUid
              );
            }
          } else {
            await notifyPaymentReceived({
              posterUid: notifyUid,
              amount: amountStr,
              taskTitle: getTaskDisplayTitleFromEscrow(postgresEscrow),
              taskId: postgresEscrow.taskId,
            });
          }
        } catch (err) {
          logger.error('Error sending payment received notifications:', err);
        }
      })();
    }

    logger.info('✅ Escrow updated on payment capture (Postgres only)', {
      escrowId: postgresEscrow.escrowId,
      razorpayOrderId,
      paymentStatus,
    });

    if (paymentStatus === 'captured') {
      if (options.fastVerification) {
        void redeemCustomerCoinsOnEscrowCapture(postgresEscrow);
      } else {
        await redeemCustomerCoinsOnEscrowCapture(postgresEscrow);
      }

      logPaymentCaptured({
        escrowId: postgresEscrow.id,
        razorpayOrderId,
        razorpayPaymentId,
        actorId: postgresEscrow.posterUid,
      }).catch(() => {});

      const { paymentRewardsFlags } = await import('../config/rewardsFlags');
      if (paymentRewardsFlags.EMIT_PAYMENT_COMPLETED_EVENTS) {
        const { UserServiceClient } = await import('../clients/UserServiceClient');
        const taskAmount = Number(postgresEscrow.taskAmount || postgresEscrow.amountInRupees || 0);
        const feePct = Number(postgresEscrow.appliedPlatformFeePercent || 0.05);
        const platformFeeInr = Math.round(taskAmount * feePct * 100) / 100;
        UserServiceClient.processRewardEvent({
          eventType: 'PAYMENT_COMPLETED',
          payload: {
            taskId: postgresEscrow.taskId,
            posterUid: postgresEscrow.posterUid,
            refereeUid: postgresEscrow.posterUid,
            performerUid: postgresEscrow.performerUid,
            amountInr: taskAmount,
            platformFeeInr,
          },
          correlationId: postgresEscrow.escrowId,
        }).catch(() => undefined);
      }

      if (capturedBookingCallbackPromise) {
        await capturedBookingCallbackPromise;
        if (capturedBookingCallbackError) throw capturedBookingCallbackError;
      }

      const escrowMetadata = (postgresEscrow.metadata || {}) as Record<string, unknown>;
      const recurringVisitId =
        typeof escrowMetadata.visitId === 'string' ? escrowMetadata.visitId.trim() : '';
      const recurringParentTaskId =
        typeof escrowMetadata.parentTaskId === 'string'
          ? escrowMetadata.parentTaskId.trim()
          : postgresEscrow.taskId;
      if (recurringVisitId && (escrowMetadata.recurringPlan === true || recurringParentTaskId)) {
        const { TaskServiceClient } = await import('../clients/TaskServiceClient');
        TaskServiceClient.notifyRecurringVisitPaymentCaptured({
          parentTaskId: recurringParentTaskId,
          visitId: recurringVisitId,
          escrowId: postgresEscrow!.escrowId,
        }).catch((err) => {
          logger.error('Recurring visit payment-captured callback failed', {
            parentTaskId: recurringParentTaskId,
            visitId: recurringVisitId,
            taskId: postgresEscrow!.taskId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    } else if (paymentStatus === 'failed') {
      logPaymentFailed({
        escrowId: postgresEscrow.id,
        razorpayOrderId,
        razorpayPaymentId,
        errorCode: (razorpayPaymentData as any)?.error_code,
        errorDescription: (razorpayPaymentData as any)?.error_description,
      }).catch(() => {});
    }

    if (options.fastVerification) {
      return { success: true, escrow: { escrowId: postgresEscrow.escrowId } };
    }

    // Convert to frontend format
    const escrowForFrontend = await convertPostgresEscrowToFrontendFormat(updatedEscrow);

    return { success: true, escrow: escrowForFrontend };
  } catch (error: any) {
    logger.error('❌ Error updating escrow on payment capture:', error);
    return { success: false, error: error.message || 'Failed to update escrow' };
  }
}

/**
 * Get escrow by ID
 * Now uses Postgres only
 */
export async function getEscrowById(
  escrowId: string,
  userId?: string,
): Promise<any | null> {
  try {
    if (!isPostgresConnected()) {
      return null;
    }

    const lookup = escrowId.startsWith('pay_')
      ? { razorpayPaymentId: escrowId }
      : { escrowId };
    let postgresEscrow = await prisma.escrow.findFirst({ where: lookup });
    
    if (!postgresEscrow && prismaDev) {
      postgresEscrow = await prismaDev.escrow.findFirst({ where: lookup });
    }

    if (!postgresEscrow && escrowId.startsWith('pay_')) {
      const paymentEnvironment = userId
        ? await resolvePaymentEnvironment(userId)
        : 'live';
      const paymentResult = await getPaymentDetails(escrowId, paymentEnvironment);
      if (!paymentResult.success) {
        logger.warn('Could not resolve pending escrow by Razorpay payment ID', {
          paymentId: escrowId,
          error: paymentResult.error,
        });
        return null;
      }

      const razorpayOrderId = String(paymentResult.payment.order_id || '').trim();
      if (!razorpayOrderId) return null;

      postgresEscrow = await prisma.escrow.findFirst({
        where: { razorpayOrderId },
      });
      if (!postgresEscrow && !userId && prismaDev) {
        postgresEscrow = await prismaDev.escrow.findFirst({
          where: { razorpayOrderId },
        });
      }
      if (
        !postgresEscrow ||
        postgresEscrow.status !== 'pending' ||
        postgresEscrow.paymentStatus !== 'pending'
      ) {
        return null;
      }
    }

    return postgresEscrow ? await convertPostgresEscrowToFrontendFormat(postgresEscrow) : null;
  } catch (error: any) {
    logger.error('❌ Error getting escrow:', error);
    return null;
  }
}

/**
 * Get escrow by Razorpay order ID
 * Now uses Postgres only
 */
export async function getEscrowByOrderId(razorpayOrderId: string): Promise<any | null> {
  try {
    if (!isPostgresConnected()) {
      return null;
    }

    let postgresEscrow = await prisma.escrow.findUnique({
      where: { razorpayOrderId },
    });

    if (!postgresEscrow && prismaDev) {
      postgresEscrow = await prismaDev.escrow.findUnique({
        where: { razorpayOrderId },
      });
    }

    return postgresEscrow ? await convertPostgresEscrowToFrontendFormat(postgresEscrow) : null;
  } catch (error: any) {
    logger.error('❌ Error getting escrow by order ID:', error);
    return null;
  }
}

async function findEscrowByBookNowLineTaskId(taskId: string) {
  const trimmed = taskId?.trim();
  if (!trimmed) return null;

  const recentBookNow = await prisma.escrow.findMany({
    where: {
      OR: [
        { bookingOrderId: { not: null } },
        { metadata: { path: ['bookingMode'], equals: 'book_now' } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    take: 80,
  });

  for (const row of recentBookNow) {
    const meta =
      row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
        ? (row.metadata as Record<string, unknown>)
        : {};
    const lineItems = Array.isArray(meta.bookNowLineItems) ? meta.bookNowLineItems : [];
    if (
      lineItems.some((item) => {
        const rowItem = item as { taskId?: string };
        return String(rowItem?.taskId || '').trim() === trimmed;
      })
    ) {
      return row;
    }
  }

  return null;
}

/** Extract booking order id from `booknow-pending-{orderId}` escrow task keys. */
export function bookingOrderIdFromPendingTaskId(taskId: string): string | null {
  const match = /^booknow-pending-(.+)$/i.exec(String(taskId || '').trim());
  return match?.[1]?.trim() || null;
}

/**
 * Resolve Postgres escrow for cancel / lookups.
 * Tries exact taskId, Book Now line metadata, then pending-placebooker order id.
 */
export async function resolveEscrowRecordForTaskId(taskId: string) {
  const trimmed = String(taskId || '').trim();
  if (!trimmed || !isPostgresConnected()) return null;

  let postgresEscrow = await prisma.escrow.findFirst({
    where: { taskId: trimmed },
    orderBy: { createdAt: 'desc' },
  });

  if (!postgresEscrow && prismaDev) {
    postgresEscrow = await prismaDev.escrow.findFirst({
      where: { taskId: trimmed },
      orderBy: { createdAt: 'desc' },
    });
  }
  if (postgresEscrow) return postgresEscrow;

  const byLineTask = await findEscrowByBookNowLineTaskId(trimmed);
  if (byLineTask) return byLineTask;

  const pendingOrderId = bookingOrderIdFromPendingTaskId(trimmed);
  if (pendingOrderId) {
    const byPendingOrder = await findEscrowByBookingOrderId(pendingOrderId);
    if (byPendingOrder) return byPendingOrder;
  }

  // Callers sometimes pass bookingOrderId as taskId for Book Now.
  const byOrderId = await findEscrowByBookingOrderId(trimmed);
  if (byOrderId) return byOrderId;

  // Last resort: query MongoDB BookingOrder for the bookingOrderId linked to this taskId,
  // then look up escrow by that bookingOrderId.
  try {
    if (mongoose.connection.readyState === 1) {
      const bookingItems = mongoose.connection.collection('bookingitems');
      const itemQuery: Record<string, unknown>[] = [{ taskId: trimmed }];
      if (mongoose.Types.ObjectId.isValid(trimmed)) {
        itemQuery.push({ taskId: new mongoose.Types.ObjectId(trimmed) });
      }
      const item = await bookingItems.findOne(
        { $or: itemQuery },
        { projection: { orderId: 1 } },
      );
      if (item?.orderId) {
        const byBookingItemOrder = await findEscrowByBookingOrderId(String(item.orderId));
        if (byBookingItemOrder) return byBookingItemOrder;
      }

      const bookingOrders = mongoose.connection.collection('bookingorders');
      const order = await bookingOrders.findOne(
        { 'pendingLines.taskId': trimmed },
        { projection: { orderId: 1 } },
      );
      if (order?.orderId) {
        const byMongoBookingOrder = await findEscrowByBookingOrderId(String(order.orderId));
        if (byMongoBookingOrder) return byMongoBookingOrder;
      }
    }
  } catch (mongoErr) {
    logger.warn('[resolveEscrowRecordForTaskId] Mongo fallback lookup failed', {
      taskId: trimmed,
      error: mongoErr instanceof Error ? mongoErr.message : String(mongoErr),
    });
  }

  return null;
}

/**
 * Get escrow by task ID
 * Now uses Postgres only
 */
export async function getEscrowByTaskId(taskId: string): Promise<any | null> {
  try {
    if (!isPostgresConnected()) {
      return null;
    }

    const postgresEscrow = await resolveEscrowRecordForTaskId(taskId);
    return postgresEscrow ? await convertPostgresEscrowToFrontendFormat(postgresEscrow) : null;
  } catch (error: any) {
    logger.error('❌ Error getting escrow by task ID:', error);
    return null;
  }
}

/** Book Now: escrow is keyed by booking order id, not always the line task id. */
export async function getEscrowByBookingOrderId(bookingOrderId: string): Promise<any | null> {
  try {
    if (!isPostgresConnected()) {
      return null;
    }

    const postgresEscrow = await findEscrowByBookingOrderId(bookingOrderId);
    return postgresEscrow ? await convertPostgresEscrowToFrontendFormat(postgresEscrow) : null;
  } catch (error: any) {
    logger.error('❌ Error getting escrow by booking order ID:', error);
    return null;
  }
}

export async function verifyAndMarkUnpaidBookingAbandoned(params: {
  bookingOrderId: string;
  posterUid: string;
}): Promise<{ success: boolean; canAbandon: boolean; escrow?: any; error?: string }> {
  const bookingOrderId = String(params.bookingOrderId || '').trim();
  const posterUid = String(params.posterUid || '').trim();
  if (!bookingOrderId || !posterUid) {
    return { success: false, canAbandon: false, error: 'Booking order and customer are required' };
  }
  if (!(await ensurePostgresReady())) {
    return { success: false, canAbandon: false, error: 'Postgres not connected' };
  }

  const escrow = await findEscrowByBookingOrderId(bookingOrderId);
  if (!escrow || escrow.posterUid !== posterUid) {
    return { success: false, canAbandon: false, error: 'Booking payment was not found' };
  }
  const razorpayOrderId = String(escrow.razorpayOrderId || '').trim();
  if (!razorpayOrderId) {
    return { success: false, canAbandon: false, error: 'Razorpay order is unavailable' };
  }

  const metadata =
    escrow.metadata && typeof escrow.metadata === 'object' && !Array.isArray(escrow.metadata)
      ? (escrow.metadata as Record<string, unknown>)
      : {};
  const environmentRow = await prisma.paymentOrderEnvironment.findUnique({
    where: { razorpayOrderId },
    select: { paymentEnvironment: true },
  });
  const paymentEnvironment = normalizePaymentEnvironment(
    environmentRow?.paymentEnvironment || metadata.paymentEnvironment,
  );
  const [orderResult, paymentsResult] = await Promise.all([
    getOrderDetails(razorpayOrderId, paymentEnvironment),
    getPaymentClient(paymentEnvironment).orders.fetchPayments(razorpayOrderId),
  ]);
  if (!orderResult.success || !orderResult.order) {
    return {
      success: false,
      canAbandon: false,
      error: orderResult.error || 'Razorpay order could not be verified',
    };
  }

  const razorpayOrder = orderResult.order as Record<string, unknown>;
  if (
    String(razorpayOrder.id || '').trim() !== razorpayOrderId ||
    String(razorpayOrder.currency || '').toUpperCase() !== 'INR' ||
    Number(razorpayOrder.amount) !== Number(escrow.amount)
  ) {
    return { success: false, canAbandon: false, error: 'Razorpay order does not match the booking payment' };
  }

  const paymentItems = Array.isArray(paymentsResult?.items) ? paymentsResult.items : [];
  const hasCapturedOrAuthorizedPayment =
    String(razorpayOrder.status || '').toLowerCase() === 'paid' ||
    Number(razorpayOrder.amount_paid || 0) > 0 ||
    paymentItems.some((payment) => {
      const status = String(payment.status || '').toLowerCase();
      return status === 'captured' || status === 'authorized' || payment.captured === true;
    });
  if (hasCapturedOrAuthorizedPayment) {
    const latest = await prisma.escrow.findUnique({ where: { id: escrow.id } });
    return {
      success: true,
      canAbandon: false,
      escrow: latest ? await convertPostgresEscrowToFrontendFormat(latest) : undefined,
    };
  }

  const latest = await prisma.escrow.findUnique({ where: { id: escrow.id } });
  if (!latest || latest.paymentStatus === 'captured' || latest.status === 'held') {
    return {
      success: true,
      canAbandon: false,
      escrow: latest ? await convertPostgresEscrowToFrontendFormat(latest) : undefined,
    };
  }
  if (
    !['pending', 'failed'].includes(String(latest.paymentStatus || '').toLowerCase()) ||
    !['pending', 'cancelled'].includes(String(latest.status || '').toLowerCase())
  ) {
    return {
      success: true,
      canAbandon: false,
      escrow: await convertPostgresEscrowToFrontendFormat(latest),
    };
  }

  const updated = await prisma.escrow.updateMany({
    where: {
      id: latest.id,
      status: latest.status,
      paymentStatus: latest.paymentStatus,
    },
    data: { status: 'cancelled', paymentStatus: 'failed' },
  });
  const current = await prisma.escrow.findUnique({ where: { id: latest.id } });
  const canAbandon = updated.count === 1 && current?.status === 'cancelled' &&
    current.paymentStatus === 'failed';
  logger.info('Verified unpaid Book Now cancellation state', {
    bookingOrderId,
    escrowId: escrow.escrowId,
    canAbandon,
  });
  return {
    success: true,
    canAbandon,
    escrow: current ? await convertPostgresEscrowToFrontendFormat(current) : undefined,
  };
}

export async function getEscrowByRazorpayPaymentId(
  paymentId: string,
  posterUid: string,
): Promise<any | null> {
  const normalizedPaymentId = String(paymentId || '').trim();
  const normalizedPosterUid = String(posterUid || '').trim();
  if (!normalizedPaymentId.startsWith('pay_') || !normalizedPosterUid) {
    return null;
  }

  try {
    if (!isPostgresConnected()) return null;

    let escrow = await prisma.escrow.findFirst({
      where: {
        razorpayPaymentId: normalizedPaymentId,
        posterUid: normalizedPosterUid,
      },
    });
    if (!escrow) {
      const environment = await resolvePaymentEnvironment(normalizedPosterUid);
      const payment = await getPaymentDetails(normalizedPaymentId, environment);
      if (!payment.success) return null;
      const orderId = String(payment.payment.order_id || '').trim();
      if (!orderId) return null;
      const matchingEscrows = await prisma.escrow.findMany({
        where: { razorpayOrderId: orderId, posterUid: normalizedPosterUid },
        take: 2,
      });
      if (matchingEscrows.length !== 1) return null;
      escrow = matchingEscrows[0];
    }

    return await convertPostgresEscrowToFrontendFormat(escrow);
  } catch (error) {
    logger.warn('Failed to get escrow by Razorpay payment ID', {
      paymentId: normalizedPaymentId,
      posterUid: normalizedPosterUid,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Per-visit escrow lookup for recurring v2 (metadata.visitId). */
export async function getEscrowByTaskIdAndVisitId(
  taskId: string,
  visitId: string,
): Promise<any | null> {
  try {
    if (!isPostgresConnected()) {
      return null;
    }

    const trimmedVisitId = visitId?.trim();
    if (!taskId?.trim() || !trimmedVisitId) {
      return null;
    }

    const visitWhere = {
      taskId,
      metadata: {
        path: ['visitId'],
        equals: trimmedVisitId,
      },
    };
    // A later abandoned order for the same visit must not hide the payment that was captured.
    const paidWhere = {
      ...visitWhere,
      OR: [
        { status: { in: ['held', 'released'] } },
        {
          paymentStatus: { in: ['captured', 'authorized'] },
          status: { notIn: ['refunded', 'cancelled'] },
        },
      ],
    };
    const findForVisit = async (client: typeof prisma): Promise<any | null> =>
      (await client.escrow.findFirst({ where: paidWhere, orderBy: { createdAt: 'desc' } })) ??
      (await client.escrow.findFirst({ where: visitWhere, orderBy: { createdAt: 'desc' } }));

    let postgresEscrow = await findForVisit(prisma);

    if (!postgresEscrow && prismaDev) {
      postgresEscrow = await findForVisit(prismaDev);
    }

    return postgresEscrow ? await convertPostgresEscrowToFrontendFormat(postgresEscrow) : null;
  } catch (error: any) {
    logger.error('❌ Error getting escrow by task ID and visit ID:', error);
    return null;
  }
}

/**
 * Get escrow status
 * Now uses Postgres only
 */
export async function getEscrowStatus(
  escrowId: string,
  userId?: string,
): Promise<{
  success: boolean;
  escrow?: any;
  error?: string;
}> {
  try {
    const escrow = await getEscrowById(escrowId, userId);

    if (!escrow) {
      return { success: false, error: 'Escrow not found' };
    }

    return { success: true, escrow };
  } catch (error: any) {
    logger.error('❌ Error getting escrow status:', error);
    return { success: false, error: error.message || 'Failed to get escrow status' };
  }
}

/**
 * Generate unique transaction ID
 */
function generateTransactionId(): string {
  return `txn_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * Release escrow funds to performer
 * This releases the held funds to the performer's account
 * Now uses Postgres only
 */
export async function releaseEscrow(
  escrowId: string,
  releasedBy: string, // UID of user releasing (should be poster)
  metadata?: Record<string, any>
): Promise<{ success: boolean; escrow?: any; transaction?: any; error?: string }> {
  try {
    if (!isPostgresConnected()) {
      logger.warn('⚠️ Postgres not connected - Cannot release escrow');
      return { success: false, error: 'Postgres not connected' };
    }

    // Find escrow in Postgres
    const postgresEscrow = await prisma.escrow.findUnique({
      where: { escrowId },
    });

    if (!postgresEscrow) {
      return { success: false, error: 'Escrow not found' };
    }

    // Validate escrow can be released
    if (postgresEscrow.status !== 'held') {
      return { 
        success: false, 
        error: `Escrow cannot be released. Current status: ${postgresEscrow.status}. Only 'held' escrows can be released.` 
      };
    }

    // Verify the person releasing is the poster
    if (postgresEscrow.posterUid !== releasedBy) {
      return { 
        success: false, 
        error: 'Only the task poster can release escrow funds' 
      };
    }

    // Verify payment was captured
    if (!postgresEscrow.razorpayPaymentId || postgresEscrow.paymentStatus !== 'captured') {
      return { 
        success: false, 
        error: 'Payment not captured. Cannot release escrow until payment is captured.' 
      };
    }

    // Generate transaction ID
    const transactionId = generateTransactionId();

    // Create payment transaction record for release (in MongoDB for now - can migrate later)
    let releaseTransaction = null;
    if (isPostgresConnected()) {
      // For now, we'll skip PaymentTransaction model (MongoDB) and rely on Postgres ledger
      // In future, we can create a PaymentTransaction table in Postgres if needed
      releaseTransaction = {
        transactionId,
        type: 'release',
        status: 'completed',
        createdAt: new Date(),
      };
    }

    // Update escrow status in Postgres
    const updatedEscrow = await prisma.escrow.update({
      where: { id: postgresEscrow.id },
      data: {
        status: 'released',
        releasedAt: new Date(),
      },
    });

    logger.info('✅ Escrow released (Postgres only)', {
      escrowId: postgresEscrow.escrowId,
      transactionId,
      taskId: postgresEscrow.taskId,
      amount: postgresEscrow.amountInRupees.toString(),
      performerUid: postgresEscrow.performerUid,
    });

    // Send notifications to performer
    logger.info('Email trigger: escrow_released', {
      performerUid: postgresEscrow.performerUid,
      amount: postgresEscrow.amountInRupees.toString(),
      taskId: postgresEscrow.taskId,
    });

    (async () => {
      try {
        if (mongoose.connection.readyState === 1 && postgresEscrow.performerUid) {
          const Profile = mongoose.connection.collection('profiles');
          const posterProfile = await Profile.findOne({ uid: postgresEscrow.posterUid }) || await Profile.findOne({ _id: new mongoose.Types.ObjectId(postgresEscrow.posterUid) });
          const performerUid = postgresEscrow.performerUid;
          const performerProfile = await Profile.findOne({ uid: performerUid }) || await Profile.findOne({ _id: new mongoose.Types.ObjectId(performerUid) });
          
          if (performerProfile) {
            const amountStr = postgresEscrow.amountInRupees.toString();
            const performerNotifyUid = String(
              performerProfile.uid || performerUid || '',
            );

            await notifyPayoutCompleted({
              performerUid: performerNotifyUid,
              amount: amountStr,
              taskTitle: getTaskDisplayTitleFromEscrow(postgresEscrow),
              taskId: postgresEscrow.taskId,
            });

            // Customer invoice ready — once per escrow after funds are released/settled.
            if (postgresEscrow.posterUid) {
              fireWhatsAppNotify({
                uid: postgresEscrow.posterUid,
                templateKey: 'wa_invoice_ready',
                category: 'payments',
                templateBody: {
                  var_1: getTaskDisplayTitleFromEscrow(postgresEscrow) || 'your task',
                },
                idempotencyKey: `wa_invoice_ready:${postgresEscrow.escrowId}`,
                metadata: {
                  workId: postgresEscrow.taskId,
                  invoiceId: postgresEscrow.escrowId,
                  triggerType: 'invoice_ready',
                  recipientRole: 'customer',
                },
              });
            }

            // Email Notification
            if (performerProfile.email) {
              await EmailServiceClient.sendEscrowReleased(
                performerProfile.email,
                performerProfile.name || 'Tasker',
                {
                  amount: Number(amountStr),
                  taskTitle: getTaskDisplayTitleFromEscrow(postgresEscrow),
                  requesterName: posterProfile?.name || 'Poster',
                  transactionId: transactionId,
                  estimatedArrival: '1-2 business days'
                },
                performerNotifyUid
              );
            }

            // SMS by default for payout
            if (performerProfile.phoneNumber || performerProfile.phone) {
              const phone = performerProfile.phoneNumber || performerProfile.phone;
              await import('../clients/Fast2SMSClient').then(m => m.Fast2SMSClient.sendSMS(
                phone,
                `ExtraHand: Rs ${amountStr} payout credited to your account. It will reflect in your bank account shortly.`
              ));
            }
          }
        }
      } catch (err) {
        logger.error('Error sending escrow released notifications:', err);
      }
    })();

    // Convert to frontend format
    const escrowForFrontend = await convertPostgresEscrowToFrontendFormat(updatedEscrow);

    return {
      success: true,
      escrow: escrowForFrontend,
      transaction: releaseTransaction,
    };
  } catch (error: any) {
    logger.error('❌ Error releasing escrow:', error);
    return { success: false, error: error.message || 'Failed to release escrow' };
  }
}

/**
 * Update escrow auto-release date (for revisions)
 * Now uses Postgres only
 * 
 * @param razorpayOrderId - Razorpay order ID
 * @param autoReleaseDate - New auto-release date (or null to cancel auto-release)
 * @returns Success status
 */
export async function updateEscrowAutoRelease(
  razorpayOrderId: string,
  autoReleaseDate: Date | null
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!isPostgresConnected()) {
      return { success: false, error: 'Postgres not connected' };
    }

    await prisma.escrow.update({
      where: { razorpayOrderId },
      data: {
        autoReleaseDate,
      },
    });

    logger.info('✅ Escrow auto-release date updated (Postgres only)', {
      razorpayOrderId,
      autoReleaseDate: autoReleaseDate?.toISOString() || 'cancelled',
    });

    return { success: true };
  } catch (error: any) {
    logger.error('❌ Error updating escrow auto-release:', error);
    return { success: false, error: error.message || 'Failed to update escrow auto-release' };
  }
}

/**
 * Link real materialized MongoDB task ID to a Book Now escrow and its associated transactions/ledgers in PostgreSQL.
 */
export async function linkRealTaskIdToBookingEscrow(params: {
  escrowId: string;
  taskId: string;
  bookingOrderId?: string;
  expectedCurrentTaskId?: string;
  lineItemTaskIds?: Array<{ packageSlug?: string; taskId: string }>;
}): Promise<{ success: boolean; escrow?: any; error?: string }> {
  try {
    const trimmedEscrowId = String(params.escrowId || '').trim();
    const resolvedTaskId = String(params.taskId || '').trim();
    if (!trimmedEscrowId || !resolvedTaskId) {
      return { success: false, error: 'escrowId and taskId are required' };
    }

    const existing = await prisma.escrow.findFirst({
      where: {
        OR: [
          { escrowId: trimmedEscrowId },
          { id: trimmedEscrowId },
        ],
      },
    });

    if (!existing) {
      return { success: false, error: 'Escrow not found' };
    }
    if (
      params.bookingOrderId &&
      existing.bookingOrderId &&
      existing.bookingOrderId !== params.bookingOrderId
    ) {
      return { success: false, error: 'Escrow is already linked to another booking' };
    }
    if (
      params.expectedCurrentTaskId &&
      existing.taskId !== params.expectedCurrentTaskId
    ) {
      return { success: false, error: 'Escrow task association changed; refresh and try again' };
    }

    const oldMeta = (existing.metadata || {}) as Record<string, unknown>;
    const oldLineItems = Array.isArray(oldMeta.bookNowLineItems)
      ? [...oldMeta.bookNowLineItems]
      : [];

    const lineItemMap = new Map<string, string>();
    if (Array.isArray(params.lineItemTaskIds)) {
      for (const item of params.lineItemTaskIds) {
        if (item.packageSlug && item.taskId) {
          lineItemMap.set(item.packageSlug, item.taskId);
        }
      }
    }

    const updatedLineItems = oldLineItems.map((item: unknown, idx: number) => {
      const rowItem = item as Record<string, unknown>;
      const slug = String(rowItem.packageSlug || rowItem.categorySlug || '').trim();
      const mappedId = lineItemMap.get(slug);
      const fallbackId = params.lineItemTaskIds?.[idx]?.taskId;
      const targetTaskId = mappedId || fallbackId || resolvedTaskId;
      return { ...rowItem, taskId: targetTaskId };
    });

    const updateResult = await prisma.escrow.updateMany({
      where: {
        id: existing.id,
        taskId: existing.taskId,
        bookingOrderId: existing.bookingOrderId,
        posterUid: existing.posterUid,
        amount: existing.amount,
        currency: existing.currency,
        status: existing.status,
        paymentStatus: existing.paymentStatus,
        refundedAt: existing.refundedAt,
        razorpayPaymentId: existing.razorpayPaymentId,
      },
      data: {
        taskId: resolvedTaskId,
        ...(params.bookingOrderId && !existing.bookingOrderId
          ? { bookingOrderId: params.bookingOrderId }
          : {}),
        metadata: {
          ...oldMeta,
          bookNowLineItems: updatedLineItems,
        } as any,
      },
    });
    if (updateResult.count !== 1) {
      return { success: false, error: 'Escrow was linked elsewhere; refresh and try again' };
    }
    const updatedEscrow = await prisma.escrow.findUnique({ where: { id: existing.id } });
    if (!updatedEscrow) {
      return { success: false, error: 'Escrow not found after linking' };
    }

    // Update Transactions with placeholder taskId
    await prisma.transaction.updateMany({
      where: {
        OR: [
          { razorpayOrderId: existing.razorpayOrderId },
          { taskId: existing.taskId },
        ],
      },
      data: {
        taskId: resolvedTaskId,
      },
    });

    // Update Ledgers with placeholder taskId
    await prisma.ledger.updateMany({
      where: {
        escrowId: existing.id,
      },
      data: {
        taskId: resolvedTaskId,
      },
    });

    logger.info('✅ Linked real taskId to Book Now escrow in Postgres', {
      escrowId: updatedEscrow.escrowId,
      oldTaskId: existing.taskId,
      newTaskId: resolvedTaskId,
      bookingOrderId: params.bookingOrderId,
    });

    const escrowForFrontend = await convertPostgresEscrowToFrontendFormat(updatedEscrow);
    return { success: true, escrow: escrowForFrontend };
  } catch (err: any) {
    logger.error('❌ Failed to link real taskId to Book Now escrow', {
      escrowId: params.escrowId,
      taskId: params.taskId,
      error: err.message,
    });
    return { success: false, error: err.message };
  }
}

async function validateOperationsBookingEscrowCharge(params: {
  escrowAmountInPaise: number;
  metadata: Record<string, unknown>;
  posterUid: string;
  paymentStatus: string | null;
  couponApplied?: boolean;
  expectedAmountInPaise?: number;
}): Promise<string | null> {
  const expectedAmount = params.expectedAmountInPaise;
  if (!Number.isSafeInteger(expectedAmount) || Number(expectedAmount) <= 0) {
    return 'Server-calculated booking total is required to link this payment';
  }

  const metadata = params.metadata;
  const couponRedemptionId = String(metadata.couponRedemptionId || '').trim();
  const couponCode = String(metadata.couponCode || '').trim().toUpperCase();
  const couponId = String(metadata.couponId || '').trim();
  const couponDiscount = Number(metadata.couponDiscount);
  const totalBeforeCoupon = Number(metadata.totalBeforeCoupon);
  const totalAfterCoupon = Number(metadata.totalAfterCoupon);
  const hasCouponMetadata = Boolean(
    couponRedemptionId ||
      couponCode ||
      couponId ||
      metadata.couponDiscount != null ||
      metadata.totalBeforeCoupon != null ||
      metadata.totalAfterCoupon != null,
  );
  const couponFlagError = getOperationsBookingCouponFlagError({
    couponApplied: params.couponApplied,
    hasCouponMetadata,
  });
  if (couponFlagError) {
    return couponFlagError;
  }
  const coinDiscount = readPendingCustomerCoinDiscountRupees(metadata);
  if (coinDiscount.gt(0)) {
    return 'Payments using customer coins cannot be reassigned to a new booking';
  }

  if (!hasCouponMetadata) {
    return params.escrowAmountInPaise === expectedAmount
      ? null
      : 'Payment amount does not match the GST-inclusive booking total';
  }

  const toPaise = (value: number) =>
    Number.isFinite(value) && value >= 0 ? Math.round(value * 100) : Number.NaN;
  const expectedFinalAmount = toPaise(totalAfterCoupon);
  if (
    !couponRedemptionId ||
    !couponCode ||
    !couponId ||
    !Number.isFinite(couponDiscount) ||
    couponDiscount <= 0 ||
    toPaise(totalBeforeCoupon) !== expectedAmount ||
    expectedFinalAmount !== params.escrowAmountInPaise
  ) {
    return 'Coupon payment details are incomplete or do not match the booking total';
  }

  const breakdown =
    metadata.amountBreakdown &&
    typeof metadata.amountBreakdown === 'object' &&
    !Array.isArray(metadata.amountBreakdown)
      ? (metadata.amountBreakdown as Record<string, unknown>)
      : {};
  const finalPayable = Number(breakdown.finalPayableAmount);
  if (
    Number.isFinite(finalPayable) &&
    toPaise(finalPayable) !== expectedFinalAmount
  ) {
    return 'Coupon payment includes an additional discount that cannot be verified';
  }

  const redemptionResult = await CouponClient.getRedemption(
    couponRedemptionId,
    params.posterUid,
  );
  const redemption = redemptionResult.redemption;
  if (
    !redemptionResult.success ||
    !redemption ||
    redemption.userId !== params.posterUid ||
    redemption.couponCode.trim().toUpperCase() !== couponCode ||
    redemption.couponId !== couponId ||
    !isEligibleOperationsBookingCouponRedemption({
      status: redemption.status,
      paymentStatus: params.paymentStatus,
      expiresAt: redemption.expiresAt,
    }) ||
    !Number.isFinite(redemption.discountAmount) ||
    Math.round(redemption.discountAmount * 100) !== Math.round(couponDiscount * 100)
  ) {
    return 'Original coupon redemption could not be verified for this customer and payment';
  }

  return null;
}

export async function linkExistingOperationsBookingEscrow(params: {
  escrowId: string;
  bookingOrderId: string;
  posterUid: string;
  taskId: string;
  linkedByAdminId: string;
  expectedAmountInPaise?: number;
  couponApplied?: boolean;
  allowVerifiedSourceAssociation?: boolean;
  allowOrphanedCapturedPayment?: boolean;
  replaceDestinationEscrowId?: string;
  destinationTaskIds?: string[];
  expectedCurrentBookingOrderId?: string | null;
  expectedCurrentTaskId?: string;
  lineItemTaskIds?: Array<{ packageSlug?: string; taskId: string }>;
}): Promise<{
  success: boolean;
  escrow?: any;
  error?: string;
  reassignedFromBookingOrderId?: string | null;
}> {
  const paymentReference = String(params.escrowId || '').trim();
  const bookingOrderId = String(params.bookingOrderId || '').trim();
  const posterUid = String(params.posterUid || '').trim();
  const taskId = String(params.taskId || '').trim();
  const linkedByAdminId = String(params.linkedByAdminId || '').trim();

  if (
    !paymentReference ||
    !bookingOrderId ||
    !posterUid ||
    !taskId ||
    !linkedByAdminId
  ) {
    return {
      success: false,
      error: 'Valid payment reference, booking, customer, task, and admin details are required',
    };
  }

  const paymentEnvironment = await resolvePaymentEnvironment(posterUid);
  let paymentResult:
    | Awaited<ReturnType<typeof getPaymentDetails>>
    | undefined;
  let existing = await prisma.escrow.findFirst({
    where: paymentReference.startsWith('pay_')
      ? { razorpayPaymentId: paymentReference }
      : { escrowId: paymentReference },
  });
  if (!existing && paymentReference.startsWith('pay_')) {
    paymentResult = await getPaymentDetails(paymentReference, paymentEnvironment);
    if (!paymentResult.success) {
      return {
        success: false,
        error: paymentResult.error || 'Could not verify the Razorpay payment',
      };
    }
    const razorpayOrderId = String(paymentResult.payment.order_id || '').trim();
    if (!razorpayOrderId) {
      return { success: false, error: 'Razorpay payment has no associated order' };
    }
    const matchingEscrows = await prisma.escrow.findMany({
      where: { razorpayOrderId, posterUid },
      take: 2,
    });
    if (matchingEscrows.length > 1) {
      return { success: false, error: 'Razorpay order is linked to multiple escrows' };
    }
    existing = matchingEscrows[0] || null;
  }
  if (!existing) {
    return { success: false, error: 'Escrow for this payment was not found' };
  }
  if (
    params.expectedCurrentBookingOrderId !== undefined &&
    existing.bookingOrderId !== params.expectedCurrentBookingOrderId
  ) {
    return { success: false, error: 'Escrow booking association changed; refresh and try again' };
  }
  if (
    params.expectedCurrentTaskId &&
    existing.taskId !== params.expectedCurrentTaskId
  ) {
    return { success: false, error: 'Escrow task association changed; refresh and try again' };
  }
  const paymentData =
    existing.razorpayPaymentData &&
    typeof existing.razorpayPaymentData === 'object' &&
    !Array.isArray(existing.razorpayPaymentData)
      ? (existing.razorpayPaymentData as Record<string, unknown>)
      : {};
  const refundedAmount =
    paymentData.amount_refunded == null
      ? 0
      : Number(paymentData.amount_refunded);
  const refundedAmountInPaise = Number.isFinite(refundedAmount)
    ? refundedAmount
    : Number.POSITIVE_INFINITY;
  const oldMetadata =
    existing.metadata &&
    typeof existing.metadata === 'object' &&
    !Array.isArray(existing.metadata)
      ? (existing.metadata as Record<string, unknown>)
      : {};
  const associatedTaskIds = Array.isArray(oldMetadata.bookNowLineItems)
    ? oldMetadata.bookNowLineItems
        .map((item) =>
          item && typeof item === 'object'
            ? String((item as Record<string, unknown>).taskId || '').trim()
            : '',
        )
        .filter(Boolean)
    : [];
  const destinationTaskIds = new Set([
    taskId,
    ...(params.lineItemTaskIds || []).map((item) =>
      String(item.taskId || '').trim(),
    ),
  ]);
  const paymentAssociationMatchesTarget =
    existing.bookingOrderId === bookingOrderId ||
    [existing.taskId, ...associatedTaskIds].some((id) =>
      destinationTaskIds.has(id),
    );
  const chargeError = await validateOperationsBookingEscrowCharge({
    escrowAmountInPaise: existing.amount.toNumber(),
    metadata: oldMetadata,
    posterUid,
    paymentStatus: existing.paymentStatus,
    couponApplied: params.couponApplied,
    expectedAmountInPaise: params.expectedAmountInPaise,
  });
  if (chargeError) {
    return { success: false, error: chargeError };
  }
  const pendingReassignmentError = getOperationsBookingEscrowReassignmentError({
    escrow: {
      posterUid: existing.posterUid,
      paymentStatus: existing.paymentStatus,
      status: existing.status,
      refundedAt: existing.refundedAt,
      currency: existing.currency,
      amountInPaise: existing.amount.toNumber(),
      razorpayOrderId: existing.razorpayOrderId,
      razorpayPaymentId: existing.razorpayPaymentId,
      refundedAmountInPaise,
      bookingOrderId: existing.bookingOrderId,
      taskId: existing.taskId,
      associatedTaskIds,
    },
    posterUid,
    bookingOrderId,
    allowVerifiedSourceAssociation: params.allowVerifiedSourceAssociation,
    allowOrphanedCapturedPayment: params.allowOrphanedCapturedPayment,
    allowedTaskIds: [
      taskId,
      ...(params.lineItemTaskIds || []).map((item) => String(item.taskId || '').trim()),
    ],
  });

  if (!pendingReassignmentError) {
    const paymentId = paymentReference.startsWith('pay_')
      ? paymentReference
      : existing.razorpayPaymentId || '';
    if (
      paymentReference.startsWith('pay_') &&
      existing.razorpayPaymentId &&
      existing.razorpayPaymentId !== paymentReference
    ) {
      return { success: false, error: 'Payment ID does not match the escrow' };
    }
    if (!paymentId) {
      return { success: false, error: 'A Razorpay payment ID is required for reassignment' };
    }
    paymentResult =
      paymentResult || (await getPaymentDetails(paymentId, paymentEnvironment));
    if (!paymentResult.success) {
      return {
        success: false,
        error: paymentResult.error || 'Could not verify the pending Razorpay payment',
      };
    }
    const razorpayPayment = paymentResult.payment as Record<string, unknown>;
    const razorpayNotes =
      razorpayPayment.notes &&
      typeof razorpayPayment.notes === 'object' &&
      !Array.isArray(razorpayPayment.notes)
        ? (razorpayPayment.notes as Record<string, unknown>)
        : {};
    const notedCustomerUid = String(
      razorpayNotes.posterUid || razorpayNotes.customerUid || razorpayNotes.userId || '',
    ).trim();
    const razorpayPaymentStatus = String(razorpayPayment.status || '').toLowerCase();
    const isRazorpayCaptured =
      razorpayPayment.captured === true && razorpayPaymentStatus === 'captured';
    const isRazorpayPending =
      !razorpayPayment.captured &&
      ['created', 'authorized'].includes(razorpayPaymentStatus);
    if (
      String(razorpayPayment.order_id || '') !== existing.razorpayOrderId ||
      String(razorpayPayment.currency || '').toUpperCase() !== 'INR' ||
      Number(razorpayPayment.amount_refunded || 0) > 0 ||
      Number(razorpayPayment.amount) !== existing.amount.toNumber() ||
      (!isRazorpayPending && !isRazorpayCaptured) ||
      (notedCustomerUid && notedCustomerUid !== posterUid) ||
      (isRazorpayCaptured &&
        !params.allowOrphanedCapturedPayment &&
        !paymentAssociationMatchesTarget)
    ) {
      return {
        success: false,
        error: 'Razorpay payment is not eligible for this customer, amount, and booking',
      };
    }

    const competingTargetEscrows = await prisma.escrow.findMany({
      where: { bookingOrderId, NOT: { id: existing.id } },
      take: 2,
    });
    if (competingTargetEscrows.length > 1) {
      return {
        success: false,
        error: 'Destination booking has multiple payment escrows and needs reconciliation',
      };
    }
    let competingTargetEscrow:
      | (typeof competingTargetEscrows)[number]
      | undefined = competingTargetEscrows[0];
    let competingTargetMetadata: Prisma.InputJsonValue | undefined;
    let competingTargetTransactionIds: string[] = [];
    if (competingTargetEscrow) {
      if (
        !params.replaceDestinationEscrowId ||
        competingTargetEscrow.escrowId !== params.replaceDestinationEscrowId
      ) {
        return { success: false, error: 'The destination booking already has another escrow' };
      }

      const competingMetadata =
        competingTargetEscrow.metadata &&
        typeof competingTargetEscrow.metadata === 'object' &&
        !Array.isArray(competingTargetEscrow.metadata)
          ? (competingTargetEscrow.metadata as Record<string, unknown>)
          : {};
      const competingPaymentData =
        competingTargetEscrow.razorpayPaymentData &&
        typeof competingTargetEscrow.razorpayPaymentData === 'object' &&
        !Array.isArray(competingTargetEscrow.razorpayPaymentData)
          ? (competingTargetEscrow.razorpayPaymentData as Record<string, unknown>)
          : {};
      const competingTaskIds = Array.isArray(competingMetadata.bookNowLineItems)
        ? competingMetadata.bookNowLineItems
            .map((item) =>
              item && typeof item === 'object'
                ? String((item as Record<string, unknown>).taskId || '').trim()
                : '',
            )
            .filter(Boolean)
        : [];
      const destinationTaskIds = (params.destinationTaskIds || [])
        .map((id) => String(id || '').trim())
        .filter(Boolean);
      const competingPendingError = getOperationsBookingEscrowReassignmentError({
        escrow: {
          posterUid: competingTargetEscrow.posterUid,
          paymentStatus: competingTargetEscrow.paymentStatus,
          status: competingTargetEscrow.status,
          refundedAt: competingTargetEscrow.refundedAt,
          currency: competingTargetEscrow.currency,
          amountInPaise: competingTargetEscrow.amount.toNumber(),
          razorpayOrderId: competingTargetEscrow.razorpayOrderId,
          razorpayPaymentId: competingTargetEscrow.razorpayPaymentId,
          refundedAmountInPaise: Number(competingPaymentData.amount_refunded || 0),
          bookingOrderId: competingTargetEscrow.bookingOrderId,
          taskId: competingTargetEscrow.taskId,
          associatedTaskIds: competingTaskIds,
        },
        posterUid,
        bookingOrderId,
        allowedTaskIds: destinationTaskIds,
      });
      if (
        competingPendingError ||
        !destinationTaskIds.length ||
        !competingTargetEscrow.razorpayPaymentId
      ) {
        return {
          success: false,
          error:
            competingPendingError ||
            'Destination escrow cannot be verified as pending for the same task',
        };
      }
      const competingPaymentResult = await getPaymentDetails(
        competingTargetEscrow.razorpayPaymentId,
        paymentEnvironment,
      );
      if (!competingPaymentResult.success) {
        return {
          success: false,
          error:
            competingPaymentResult.error ||
            'Could not verify the destination payment status',
        };
      }
      const competingPayment =
        competingPaymentResult.payment as Record<string, unknown>;
      const competingNotes =
        competingPayment.notes &&
        typeof competingPayment.notes === 'object' &&
        !Array.isArray(competingPayment.notes)
          ? (competingPayment.notes as Record<string, unknown>)
          : {};
      const competingCustomerUid = String(
        competingNotes.posterUid ||
          competingNotes.customerUid ||
          competingNotes.userId ||
          '',
      ).trim();
      if (
        String(competingPayment.order_id || '') !==
          competingTargetEscrow.razorpayOrderId ||
        String(competingPayment.currency || '').toUpperCase() !== 'INR' ||
        Number(competingPayment.amount_refunded || 0) > 0 ||
        competingPayment.captured === true ||
        !['created', 'authorized'].includes(
          String(competingPayment.status || '').toLowerCase(),
        ) ||
        (competingCustomerUid && competingCustomerUid !== posterUid)
      ) {
        return {
          success: false,
          error: 'Destination escrow is not a pending payment for this customer',
        };
      }
      const competingTransactions = await prisma.transaction.findMany({
        where: { razorpayOrderId: competingTargetEscrow.razorpayOrderId },
        select: {
          id: true,
          userId: true,
          taskId: true,
          razorpayOrderId: true,
          razorpayPaymentId: true,
          status: true,
        },
      });
      if (
        competingTransactions.length > 1 ||
        (competingTransactions.length === 1 &&
          (competingTransactions[0].userId !== posterUid ||
            competingTransactions[0].razorpayPaymentId !==
              competingTargetEscrow.razorpayPaymentId ||
            !['created', 'authorized', 'pending'].includes(
              competingTransactions[0].status,
            ) ||
            (competingTransactions[0].taskId &&
              !destinationTaskIds.includes(competingTransactions[0].taskId))))
      ) {
        return {
          success: false,
          error: 'Destination transaction is not eligible to be unlinked',
        };
      }
      competingTargetMetadata = {
        ...competingMetadata,
        lastOperationsPaymentUnlink: {
          linkedByAdminId,
          bookingOrderId,
          taskIds: destinationTaskIds,
          unlinkedAt: new Date().toISOString(),
          reason: 'replaced-by-pending-operations-payment',
        },
      } as Prisma.InputJsonValue;
      competingTargetTransactionIds = competingTransactions.map(
        (transaction) => transaction.id,
      );
    }

    const transactionFilters: Record<string, unknown>[] = [
      { razorpayOrderId: existing.razorpayOrderId },
    ];
    if (paymentId) transactionFilters.push({ razorpayPaymentId: paymentId });
    const transactions = await prisma.transaction.findMany({
      where: {
        OR: transactionFilters,
      },
      select: {
        id: true,
        userId: true,
        taskId: true,
        razorpayOrderId: true,
        razorpayPaymentId: true,
        amount: true,
        status: true,
      },
    });
    if (
      transactions.length > 1 ||
      (transactions.length === 1 &&
        !isReassignablePendingOperationsTransaction({
          transaction: {
            ...transactions[0],
            taskId: transactions[0].taskId || null,
            amount: Number(transactions[0].amount),
          },
          posterUid,
          orderId: existing.razorpayOrderId,
          paymentId,
          allowedTaskIds: [
            taskId,
            ...(params.lineItemTaskIds || []).map((item) =>
              String(item.taskId || '').trim(),
            ),
          ],
          allowVerifiedSourceAssociation: params.allowVerifiedSourceAssociation,
          allowOrphanedCapturedPayment: params.allowOrphanedCapturedPayment,
          allowCapturedForTargetAssociation: paymentAssociationMatchesTarget,
        }))
    ) {
      return {
        success: false,
        error: 'A transaction for this payment is not eligible for pending reassignment',
      };
    }

    const oldBookingOrderId = existing.bookingOrderId;
    const oldTaskId = existing.taskId;
    const oldLineItems = Array.isArray(oldMetadata.bookNowLineItems)
      ? oldMetadata.bookNowLineItems
      : [];
    const lineItemTaskMap = new Map(
      (params.lineItemTaskIds || [])
        .filter((item) => item.packageSlug && item.taskId)
        .map((item) => [String(item.packageSlug), String(item.taskId)]),
    );
    const reassignedLineItems = oldLineItems.length
      ? oldLineItems.map((item, index) => {
          const lineItem = item as Record<string, unknown>;
          const slug = String(lineItem.packageSlug || lineItem.categorySlug || '').trim();
          const mappedTaskId =
            lineItemTaskMap.get(slug) ||
            params.lineItemTaskIds?.[index]?.taskId ||
            taskId;
          return { ...lineItem, taskId: mappedTaskId };
        })
      : (params.lineItemTaskIds || []).map((item) => ({
          packageSlug: item.packageSlug,
          taskId: item.taskId,
        }));
    const reassignmentAt = new Date();
    let updatedEscrow: Awaited<ReturnType<typeof prisma.escrow.findUnique>>;
    try {
      updatedEscrow = await prisma.$transaction(async (tx) => {
        if (competingTargetEscrow) {
          const unlinkResult = await tx.escrow.updateMany({
            where: {
              id: competingTargetEscrow.id,
              bookingOrderId,
              posterUid,
              status: 'pending',
              paymentStatus: 'pending',
              refundedAt: null,
              razorpayPaymentId: competingTargetEscrow.razorpayPaymentId,
            },
            data: {
              bookingOrderId: null,
              metadata: competingTargetMetadata,
            },
          });
          if (unlinkResult.count !== 1) {
            throw new Error('Destination pending escrow changed before it could be unlinked');
          }
          for (const transactionId of competingTargetTransactionIds) {
            await tx.transaction.updateMany({
              where: {
                id: transactionId,
                status: { in: ['created', 'authorized', 'pending'] },
              },
              data: { taskId: null },
            });
          }
          await tx.ledger.updateMany({
            where: { escrowId: competingTargetEscrow.id },
            data: { taskId: null },
          });
          await tx.auditLog.create({
            data: {
              entityType: 'escrow',
              entityId: competingTargetEscrow.escrowId,
              action: 'updated',
              actorId: linkedByAdminId,
              actorType: 'admin',
              source: 'operations-booking-pending-payment-replacement',
              oldValue: {
                bookingOrderId,
                taskId: competingTargetEscrow.taskId,
                status: competingTargetEscrow.status,
                paymentStatus: competingTargetEscrow.paymentStatus,
              },
              newValue: {
                bookingOrderId: null,
                taskId: competingTargetEscrow.taskId,
                status: competingTargetEscrow.status,
                paymentStatus: competingTargetEscrow.paymentStatus,
              },
            },
          });
        }
        const updateResult = await tx.escrow.updateMany({
          where: {
            id: existing.id,
            taskId: oldTaskId,
            bookingOrderId: oldBookingOrderId,
            posterUid,
            amount: existing.amount,
            status: isRazorpayCaptured ? 'held' : 'pending',
            paymentStatus: isRazorpayCaptured ? 'captured' : 'pending',
            refundedAt: null,
            razorpayPaymentId: existing.razorpayPaymentId,
          },
          data: {
            taskId,
            bookingOrderId,
            razorpayPaymentId: paymentId,
            metadata: {
              ...oldMetadata,
              lastOperationsPaymentReassignment: {
                linkedByAdminId,
                fromBookingOrderId: oldBookingOrderId,
                toBookingOrderId: bookingOrderId,
                fromTaskId: oldTaskId,
                toTaskId: taskId,
                reassignedAt: reassignmentAt.toISOString(),
              },
              bookNowLineItems: reassignedLineItems,
            } as Prisma.InputJsonValue,
          },
        });
        if (updateResult.count !== 1) {
          throw new Error('Escrow changed during reassignment; refresh and try again');
        }

        if (transactions.length === 1) {
          await tx.transaction.update({
            where: { id: transactions[0].id },
            data: { taskId, razorpayPaymentId: paymentId },
          });
        }
        await tx.ledger.updateMany({
          where: { escrowId: existing.id },
          data: { taskId },
        });
        await tx.auditLog.create({
          data: {
            entityType: 'escrow',
            entityId: existing.escrowId,
            action: 'updated',
            actorId: linkedByAdminId,
            actorType: 'admin',
            source: 'operations-booking-payment-reassignment',
            oldValue: {
              bookingOrderId: oldBookingOrderId,
              taskId: oldTaskId,
              razorpayPaymentId: existing.razorpayPaymentId,
              status: existing.status,
              paymentStatus: existing.paymentStatus,
            },
            newValue: {
              bookingOrderId,
              taskId,
              razorpayPaymentId: paymentId,
              status: existing.status,
              paymentStatus: existing.paymentStatus,
            },
          },
        });

        return tx.escrow.findUnique({ where: { id: existing.id } });
      });
    } catch (error) {
      logger.warn('Operations booking escrow reassignment failed', {
        escrowId: existing.escrowId,
        bookingOrderId,
        linkedByAdminId,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Pending escrow reassignment failed',
      };
    }
    if (!updatedEscrow) {
      return { success: false, error: 'Escrow not found after reassignment' };
    }
    if (isRazorpayCaptured && existing.paymentStatus !== 'captured') {
      const captureResult = await updateEscrowOnPaymentCapture(
        existing.razorpayOrderId,
        paymentId,
        'captured',
        razorpayPayment,
      );
      if (!captureResult.success) {
        return {
          success: false,
          error:
            captureResult.error ||
            'Payment was captured, but its booking status could not be synchronized',
        };
      }
      updatedEscrow = await prisma.escrow.findUnique({ where: { id: existing.id } });
      if (!updatedEscrow) {
        return { success: false, error: 'Escrow not found after capture synchronization' };
      }
    }
    return {
      success: true,
      escrow: await convertPostgresEscrowToFrontendFormat(updatedEscrow),
      reassignedFromBookingOrderId: oldBookingOrderId,
    };
  }

  const allowedTaskIds = new Set([
    taskId,
    ...(params.lineItemTaskIds || []).map((item) => String(item.taskId || '').trim()),
  ]);
  const validationError = getOperationsBookingEscrowLinkError({
    escrow: {
      posterUid: existing.posterUid,
      paymentStatus: existing.paymentStatus,
      status: existing.status,
      refundedAt: existing.refundedAt,
      currency: existing.currency,
      amountInPaise: existing.amount.toNumber(),
      razorpayOrderId: existing.razorpayOrderId,
      razorpayPaymentId: existing.razorpayPaymentId,
      refundedAmountInPaise,
      bookingOrderId: existing.bookingOrderId,
      taskId: existing.taskId,
    },
    posterUid,
    bookingOrderId,
    allowedTaskIds: [...allowedTaskIds],
  });
  if (validationError) {
    return { success: false, error: validationError };
  }

  if (
    paymentReference.startsWith('pay_') &&
    existing.razorpayPaymentId !== paymentReference
  ) {
    return { success: false, error: 'Payment ID does not match the escrow' };
  }

  return linkRealTaskIdToBookingEscrow({
    escrowId: existing.escrowId,
    taskId,
    bookingOrderId,
    expectedCurrentTaskId: existing.taskId,
    lineItemTaskIds: params.lineItemTaskIds,
  });
}
