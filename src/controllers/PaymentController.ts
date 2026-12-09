import { Response, Request } from 'express';
import {
  createOrder,
  verifyPaymentSignature,
  getOrderDetails,
  getPaymentDetails,
  createRefund,
  createRefundAmountPaise,
} from '../services/paymentService';
import {
  backfillCapturedPaymentDetails,
  updateEscrowOnPaymentCapture,
} from '../services/escrowService';
import {
  cancelPayment as cancelPaymentOrder,
  cancelEscrow,
  cancelEscrowByTaskId,
  cancelEscrowByBookingOrderId,
  resolveEscrowForCancellation,
} from '../services/cancellationService';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/AppError';
import { issueDirectRefund, resolveUserDirectRefund } from '../services/recurringVisitRefundSync';
import {
  callerMaySupplySettlement,
  callerRoleForEscrow,
  requireCallerIdentity,
  resolvePaymentCaller,
} from '../utils/paymentCaller';
import logger from '../config/logger';
import { validateCapturedRazorpayPayment } from '../utils/capturedPaymentValidation';
import { prisma } from '../config/prisma';
import { isReviewBypassOrderId } from '../utils/reviewBypass';
import { processBookNowLineItemRefund } from '../services/refundService';
import { createPerformerCancellationPenalty } from '../services/performerPenaltyService';
import { normalizePaymentEnvironment, paymentKeys, resolvePaymentEnvironment } from '../config/paymentEnvironment';
import { resolvePaymentEnvironmentForPayment } from '../services/paymentService';

async function resolveStoredPaymentEnvironment(orderId: string) {
  const persistedEnvironment = await resolvePaymentEnvironmentForPayment(undefined, orderId);
  if (persistedEnvironment === 'test') return persistedEnvironment;

  const escrow = await prisma.escrow.findUnique({
    where: { razorpayOrderId: orderId },
    select: { metadata: true },
  });
  const escrowEnvironment = (escrow?.metadata as any)?.paymentEnvironment;
  if (escrowEnvironment) return normalizePaymentEnvironment(escrowEnvironment);

  const idempotency = await prisma.paymentOrderIdempotency.findFirst({
    where: { razorpayOrderId: orderId },
    select: { paymentEnvironment: true, orderPayload: true },
  });
  return normalizePaymentEnvironment(
    idempotency?.paymentEnvironment || (idempotency?.orderPayload as any)?.paymentEnvironment || persistedEnvironment,
  );
}

function verifySignatureAcrossEnvironments(
  orderId: string,
  paymentId: string,
  signature: string,
  preferred: 'live' | 'test',
  allowFallback: boolean,
): { result: ReturnType<typeof verifyPaymentSignature>; environment: 'live' | 'test' } {
  const first = verifyPaymentSignature(orderId, paymentId, signature, preferred);
  if (first.success || !allowFallback) return { result: first, environment: preferred };

  const alternate = preferred === 'live' ? 'test' : 'live';
  const second = verifyPaymentSignature(orderId, paymentId, signature, alternate);
  return second.success
    ? { result: second, environment: alternate }
    : { result: first, environment: preferred };
}
export class PaymentController {
  /**
   * POST /api/v1/payment/create-order
   */
  static async createOrder(req: Request, res: Response): Promise<void> {
    const { amount, currency, metadata } = req.body;
    const authenticatedUid = String(
      req.headers['x-user-id'] || metadata?.posterUid || '',
    ).trim();
    await resolvePaymentEnvironment(authenticatedUid);
    const rawIdempotencyKey =
      (req.headers['idempotency-key'] as string | undefined) ||
      (req.headers['Idempotency-Key'] as string | undefined) ||
      (req.body && typeof req.body.idempotencyKey === 'string'
        ? (req.body.idempotencyKey as string)
        : undefined);
    const idempotencyKey = rawIdempotencyKey?.trim() || undefined;

    if (!amount || amount <= 0) {
      throw new BadRequestError('Invalid amount');
    }

    const result = await createOrder(
      amount,
      currency || 'INR',
      metadata || {},
      authenticatedUid,
      idempotencyKey,
    );

    if (!result.success) {
      throw new Error(result.error || 'Failed to create order');
    }

    res.json({ order: result.order });
  }

  /**
   * POST /api/v1/payment/verify-payment
   */
  static async verifyPayment(req: Request, res: Response): Promise<void> {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    const uid = (req.headers['x-user-id'] as string | undefined)?.trim();

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      throw new BadRequestError('Missing required parameters');
    }

    if (isReviewBypassOrderId(razorpay_order_id)) {
      if (!uid) {
        throw new BadRequestError('Missing user context');
      }
      const escrowRow = await prisma.escrow.findUnique({
        where: { razorpayOrderId: razorpay_order_id },
      });
      if (!escrowRow) {
        throw new BadRequestError('Escrow not found');
      }
      if (escrowRow.posterUid !== uid) {
        throw new BadRequestError('Forbidden');
      }
      const meta = escrowRow.metadata as Record<string, unknown> | null;
      if (!meta || meta.reviewBypass !== true) {
        throw new BadRequestError('Invalid review payment order');
      }
      const paymentEntity = {
        id: razorpay_payment_id,
        entity: 'payment',
        reviewBypass: true,
      };
      await updateEscrowOnPaymentCapture(
        razorpay_order_id,
        razorpay_payment_id,
        'captured',
        paymentEntity
      );
      res.json({
        success: true,
        message: 'Payment verified (review bypass)',
      });
      return;
    }

    const requestedEnvironment = normalizePaymentEnvironment(req.body.payment_environment);
    let paymentEnvironment = req.body.payment_environment
      ? requestedEnvironment
      : await resolveStoredPaymentEnvironment(razorpay_order_id);
    logger.info('[PAYMENT DEBUG] Verification request', {
      requestedEnvironment: req.body.payment_environment ? requestedEnvironment : 'not_provided',
      paymentEnvironment,
      orderIdSuffix: String(razorpay_order_id).slice(-8),
      paymentIdPresent: Boolean(razorpay_payment_id),
      signaturePresent: Boolean(razorpay_signature),
    });
    const verification = verifySignatureAcrossEnvironments(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      paymentEnvironment,
      !req.body.payment_environment,
    );
    paymentEnvironment = verification.environment;
    const result = verification.result;

    if (!result.success) {
      throw new BadRequestError(result.message || result.error || 'Payment verification failed');
    }

    const authoritativePayment = await getPaymentDetails(
      razorpay_payment_id,
      paymentEnvironment,
    );
    if (!authoritativePayment.success) {
      throw new BadRequestError(
        authoritativePayment.error || 'Could not verify the Razorpay payment',
      );
    }
    const authoritativeOrder = await getOrderDetails(
      razorpay_order_id,
      paymentEnvironment,
    );
    if (!authoritativeOrder.success || !authoritativeOrder.order) {
      throw new BadRequestError(
        authoritativeOrder.error || 'Could not verify the Razorpay order',
      );
    }
    const captureValidation = validateCapturedRazorpayPayment({
      payment: authoritativePayment.payment,
      order: authoritativeOrder.order,
      expectedPaymentId: razorpay_payment_id,
      expectedOrderId: razorpay_order_id,
    });
    if (!captureValidation.success) {
      throw new BadRequestError(captureValidation.error);
    }

    const captureResult = await updateEscrowOnPaymentCapture(
      razorpay_order_id,
      razorpay_payment_id,
      'captured',
      captureValidation.payment,
      { fastVerification: true, captureAuthoritativelyVerified: true },
    );

    if (!captureResult.success) {
      const missingEscrow = /escrow not found/i.test(String(captureResult.error || ''));
      // Grocery / QC payments are verified by signature only — they never create task escrow.
      if (missingEscrow) {
        logger.info('Payment verified with no escrow (non-task payment)', {
          razorpay_order_id,
          razorpay_payment_id,
        });
        res.json({
          success: true,
          message: result.message,
          escrow: false,
        });
        return;
      }
      logger.error('Escrow update failed after payment verification', {
        razorpay_order_id,
        razorpay_payment_id,
        error: captureResult.error,
      });
      throw new BadRequestError(
        captureResult.error ||
          'Payment was received but escrow could not be saved. Please contact support with your payment ID.',
      );
    }

    // Payment details are supplemental audit data; don't make customer confirmation
    // wait on another Razorpay API call after the signature has been verified.
    if (captureResult.escrow) {
      void getPaymentDetails(razorpay_payment_id, paymentEnvironment)
        .then(async (paymentResult) => {
          if (!paymentResult.success) {
            logger.warn('Could not fetch payment details for background backfill', {
              razorpay_order_id,
              razorpay_payment_id,
              error: paymentResult.error,
            });
            return;
          }
          if (String(paymentResult.payment?.order_id || '') !== razorpay_order_id) {
            logger.warn('Skipped payment details backfill for a different Razorpay order', {
              razorpay_order_id,
              razorpay_payment_id,
            });
            return;
          }
          await backfillCapturedPaymentDetails(
            razorpay_order_id,
            razorpay_payment_id,
            paymentResult.payment,
          );
        })
        .catch((fetchErr) => {
          logger.warn('Background payment details backfill failed', {
            razorpay_order_id,
            razorpay_payment_id,
            error: fetchErr instanceof Error ? fetchErr.message : String(fetchErr),
          });
        });
    }

    res.json({
      success: true,
      message: result.message,
      escrowId: captureResult.escrow?.escrowId,
    });
  }

  /**
   * POST /api/v1/payment/verify-signature
   * Service-authenticated verification for payments that do not use task escrow
   * (for example Quick Commerce orders).
   */
  static async verifySignatureOnly(req: Request, res: Response): Promise<void> {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      throw new BadRequestError('Missing required parameters');
    }

    const requestedEnvironment = normalizePaymentEnvironment(req.body.payment_environment);
    let paymentEnvironment = req.body.payment_environment
      ? requestedEnvironment
      : await resolveStoredPaymentEnvironment(razorpay_order_id);
    const verification = verifySignatureAcrossEnvironments(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      paymentEnvironment,
      !req.body.payment_environment,
    );
    paymentEnvironment = verification.environment;
    const result = verification.result;
    if (!result.success) {
      throw new BadRequestError(
        result.message || result.error || 'Payment verification failed',
      );
    }

    const paymentResult = await getPaymentDetails(razorpay_payment_id, paymentEnvironment);
    if (paymentResult.success) {
      const paymentOrderId = String(paymentResult.payment?.order_id || '');
      if (paymentOrderId && paymentOrderId !== razorpay_order_id) {
        throw new BadRequestError('Payment does not belong to this order');
      }
    } else {
      logger.warn('verify-signature: Razorpay fetch failed after HMAC ok', {
        razorpay_order_id,
        razorpay_payment_id,
        error: paymentResult.error,
      });
    }

    res.json({ success: true, message: result.message });
  }

  /**
   * GET /api/v1/payment/order-status/:orderId
   */
  static async getOrderStatus(req: Request, res: Response): Promise<void> {
    const { orderId } = req.params;
    const paymentEnvironment = await resolveStoredPaymentEnvironment(orderId);

    const result = await getOrderDetails(orderId, paymentEnvironment);

    if (!result.success) {
      if (result.statusCode === 404) {
        res.status(404).json({
          success: false,
          error: result.error || 'Order not found',
          code: (result as any).errorCode || 'PAYMENT_ORDER_NOT_FOUND',
        });
        return;
      }
      res.status(500).json({
        success: false,
        error: result.error || 'Failed to get order details',
        code: (result as any).errorCode || 'PAYMENT_ORDER_STATUS_FETCH_FAILED',
      });
      return;
    }

    const order = result.order as any;
    const statusRaw = String(order?.status || '').toLowerCase();
    const amountPaid = Number(order?.amount_paid || 0);
    const statusHint =
      statusRaw === 'paid'
        ? 'PAYMENT_CAPTURED'
        : statusRaw === 'attempted' && amountPaid <= 0
          ? 'PAYMENT_ATTEMPTED_NOT_CAPTURED'
          : statusRaw === 'created'
            ? 'PAYMENT_PENDING'
            : 'PAYMENT_STATUS_UNKNOWN';

    res.json({
      order,
      statusHint,
    });
  }

  /**
   * POST /api/v1/payment/refund
   */
  static async createRefund(req: Request, res: Response): Promise<void> {
    const {
      paymentId: rawPaymentId,
      razorpay_payment_id,
      amount,
      amountPaise,
      notes: rawNotes,
    } = req.body;
    const paymentId = rawPaymentId || razorpay_payment_id;

    if (!paymentId) {
      throw new BadRequestError('Payment ID is required');
    }

    const caller = resolvePaymentCaller(req);
    if (caller.kind === 'user') {
      const userOutcome = await resolveUserDirectRefund(String(paymentId), requireCallerIdentity(caller));
      if (userOutcome.kind === 'not_found') throw new NotFoundError('Payment not found');
      if (userOutcome.kind === 'forbidden') throw new ForbiddenError('You can only refund your own payments');
      if (userOutcome.kind === 'rejected') throw new ConflictError(userOutcome.error);
      res.json({ success: true, refund: userOutcome.refund, refundId: userOutcome.refund.id });
      return;
    }

    const requestedPaise =
      amountPaise != null
        ? Number(amountPaise)
        : amount != null && amount !== ''
        ? Math.round(Number(amount) * 100)
        : null;
    const refundNotes: Record<string, string> = {};
    if (rawNotes && typeof rawNotes === 'object' && !Array.isArray(rawNotes)) {
      for (const key of ['source', 'orderNumber', 'reason']) {
        const value = rawNotes[key];
        if (typeof value === 'string' && value.trim()) {
          refundNotes[key] = value.trim().slice(0, 255);
        }
      }
    }
    const paymentEnvironment = await resolvePaymentEnvironmentForPayment(paymentId);
    const outcome = await issueDirectRefund(
      String(paymentId),
      () =>
        amountPaise != null
          ? createRefundAmountPaise(
              paymentId,
              Number(amountPaise),
              paymentEnvironment,
              Object.keys(refundNotes).length > 0 ? refundNotes : undefined,
            )
          : createRefund(paymentId, amount, paymentEnvironment),
      { requestedPaise },
    );

    if (outcome.kind === 'rejected') {
      throw new ConflictError(outcome.error);
    }
    if (outcome.kind === 'already_refunded') {
      res.json({
        success: true,
        refund: outcome.refund,
        refundId: outcome.refund.id,
      });
      return;
    }

    const result = outcome.result;
    if (!result.success) {
      throw new Error(result.error || 'Failed to create refund');
    }

    res.json({
      success: true,
      refund: result.refund,
      refundId: result.refund?.id,
    });
  }

  /**
   * POST /api/v1/payment/cancel
   */
  static async cancelPayment(req: Request, res: Response): Promise<void> {
    const {
      razorpayOrderId,
      escrowId,
      taskId,
      bookingOrderId,
      reason,
      userId,
      cancelledBy,
      taskStartDate,
      assignedAt,
      feeBaseAmount,
      taskTitle,
      catalogId,
      partnerReachedLocation,
      partnerAssigned,
      settlement,
      precomputedSettlement,
    } = req.body;

    logger.info('[PaymentController.cancelPayment] Request received', {
      razorpayOrderId,
      escrowId,
      taskId,
      bookingOrderId,
      cancelledBy,
      taskStartDate,
      assignedAt,
      feeBaseAmount,
      partnerAssigned,
      hasReason: Boolean(reason),
      userId,
      hasSettlement: Boolean(settlement || precomputedSettlement),
    });

    const taskStart = taskStartDate ? new Date(taskStartDate) : undefined;
    const assignedAtDate = assignedAt ? new Date(assignedAt) : undefined;
    const feeBaseParsed =
      feeBaseAmount != null && feeBaseAmount !== '' ? Number(feeBaseAmount) : NaN;
    const feeBaseToPass = Number.isFinite(feeBaseParsed) ? feeBaseParsed : undefined;

    const rawSettlement = settlement || precomputedSettlement;
    let settlementToPass:
      | {
          refundAmountPaise: number;
          workerCompensationPaise: number;
          platformRetainedAmountPaise: number;
        }
      | undefined;
    if (rawSettlement && typeof rawSettlement === 'object') {
      const refundAmountPaise = Math.trunc(Number(rawSettlement.refundAmountPaise));
      const workerCompensationPaise = Math.trunc(Number(rawSettlement.workerCompensationPaise));
      const platformRetainedAmountPaise = Math.trunc(
        Number(rawSettlement.platformRetainedAmountPaise),
      );
      if (
        Number.isFinite(refundAmountPaise) &&
        Number.isFinite(workerCompensationPaise) &&
        Number.isFinite(platformRetainedAmountPaise)
      ) {
        settlementToPass = {
          refundAmountPaise: Math.max(0, refundAmountPaise),
          workerCompensationPaise: Math.max(0, workerCompensationPaise),
          platformRetainedAmountPaise: Math.max(0, platformRetainedAmountPaise),
        };
      }
    }

    const partnerAssignedToPass =
      typeof partnerAssigned === 'boolean' ? partnerAssigned : undefined;

    const caller = resolvePaymentCaller(req);
    if (settlementToPass && !callerMaySupplySettlement(caller)) {
      logger.warn('[PaymentController.cancelPayment] Ignoring settlement from an untrusted caller', {
        callerKind: caller.kind,
        callerService: caller.service || null,
      });
      settlementToPass = undefined;
    }

    const common = {
      reason,
      userId,
      cancelledBy,
      taskStartDate: taskStart,
      assignedAt: assignedAtDate,
      feeBaseAmount: feeBaseToPass,
      taskTitle: typeof taskTitle === 'string' ? taskTitle : undefined,
      catalogId: typeof catalogId === 'string' ? catalogId : undefined,
      partnerReachedLocation: Boolean(partnerReachedLocation),
      partnerAssigned: partnerAssignedToPass,
      precomputedSettlement: settlementToPass,
    };

    let result;

    if (caller.kind === 'user') {
      // App request: the payment must be the caller's, and identity, role and fee inputs come from
      // the escrow record — never from the request body.
      const uids = requireCallerIdentity(caller);
      const resolved = await resolveEscrowForCancellation({ razorpayOrderId, bookingOrderId, escrowId, taskId });
      if ('error' in resolved) {
        if (resolved.notFound) throw new NotFoundError(resolved.error);
        if (/postgres/i.test(resolved.error)) throw new Error(resolved.error);
        throw new BadRequestError(resolved.error);
      }
      const role = callerRoleForEscrow(resolved.escrow, uids);
      if (!role) {
        throw new ForbiddenError('You can only cancel your own payments');
      }
      result = await cancelPaymentOrder({
        razorpayOrderId: resolved.escrow.razorpayOrderId,
        reason,
        userId: uids[0],
        cancelledBy: role,
        taskStartDate: taskStart,
        taskTitle: common.taskTitle,
      });
    } else if (razorpayOrderId) {
      result = await cancelPaymentOrder({
        razorpayOrderId,
        ...common,
      });
    } else if (bookingOrderId) {
      // Book Now: escrow.taskId is often `booknow-pending-{orderId}`; prefer booking order.
      result = await cancelEscrowByBookingOrderId({
        bookingOrderId: String(bookingOrderId),
        ...common,
      });
    } else if (escrowId) {
      result = await cancelEscrow({
        escrowId,
        ...common,
      });
    } else if (taskId) {
      result = await cancelEscrowByTaskId({
        taskId,
        ...common,
      });
    } else {
      throw new BadRequestError(
        'Either razorpayOrderId, escrowId, bookingOrderId, or taskId is required',
      );
    }

    if (!result.success) {
      logger.error('[PaymentController.cancelPayment] Cancel/refund failed', {
        razorpayOrderId,
        escrowId,
        taskId,
        bookingOrderId,
        cancelledBy,
        error: result.error,
      });
      if (result.refundPending) {
        throw new ConflictError(result.error || 'Refund could not be processed; the payment was not cancelled');
      }
      throw new Error(result.error || 'Failed to cancel payment');
    }

    const response: any = {
      success: true,
      cancelled: result.cancelled,
      refundRequired: result.refundRequired,
    };

    // Include refund details if processed
    if ('refund' in result && result.refund) {
      response.refund = result.refund;
    }

    logger.info('[PaymentController.cancelPayment] Cancel/refund completed', {
      razorpayOrderId,
      escrowId,
      taskId,
      cancelledBy,
      cancelled: result.cancelled,
      refundRequired: result.refundRequired,
      refund: 'refund' in result ? result.refund : undefined,
    });

    res.json(response);
  }

  /**
   * POST /api/v1/payment/book-now/cancel-line-item
   * Partial refund for one service in a multi-item Book Now checkout.
   */
  static async cancelBookNowLineItem(req: Request, res: Response): Promise<void> {
    const {
      bookingOrderId,
      taskId,
      lineAmountRupees,
      taskStartDate,
      assignedAt,
      reason,
      userId,
      taskTitle,
      isLastActiveItem,
      catalogId,
      partnerReachedLocation,
      partnerAssigned,
    } = req.body;

    // The line amount and fee inputs come from the caller, so only task-service (which owns the
    // booking and its cancellation rules) may request a line-item refund.
    if (resolvePaymentCaller(req).kind === 'user') {
      throw new ForbiddenError('Cancel the booked service from the task to get a refund');
    }

    if (!bookingOrderId || !taskId || lineAmountRupees == null || !taskStartDate) {
      throw new BadRequestError(
        'bookingOrderId, taskId, lineAmountRupees, and taskStartDate are required',
      );
    }

    const amount = Number(lineAmountRupees);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestError('lineAmountRupees must be a positive number');
    }

    const result = await processBookNowLineItemRefund({
      bookingOrderId: String(bookingOrderId),
      taskId: String(taskId),
      lineAmountRupees: amount,
      taskStartDate: new Date(taskStartDate),
      assignedAt: assignedAt ? new Date(assignedAt) : null,
      reason: typeof reason === 'string' ? reason : undefined,
      userId: typeof userId === 'string' ? userId : undefined,
      taskTitle: typeof taskTitle === 'string' ? taskTitle : undefined,
      isLastActiveItem: Boolean(isLastActiveItem),
      catalogId: typeof catalogId === 'string' ? catalogId : undefined,
      partnerReachedLocation: Boolean(partnerReachedLocation),
      partnerAssigned: typeof partnerAssigned === 'boolean' ? partnerAssigned : undefined,
    });

    if (!result.success) {
      throw new BadRequestError(result.error || 'Partial refund failed');
    }

    res.json({ success: true, refund: result.refund });
  }

  /**
   * POST /api/v1/payment/book-now/partner-penalty
   * Penalty-only for a partner-cancelled Book Now task. Applies the performer
   * cancellation policy (platform fee + GST more than 24h out, 10% within 24h)
   * and deducts from the partner's future payout — no customer refund.
   */
  static async createPerformerPenalty(req: Request, res: Response): Promise<void> {
    const {
      performerUid,
      taskId,
      taskStartDate,
      feeBaseAmount,
      reason,
      taskTitle,
      escrowId,
    } = req.body;

    if (!performerUid || !taskId || !taskStartDate || feeBaseAmount == null) {
      throw new BadRequestError(
        'performerUid, taskId, taskStartDate, and feeBaseAmount are required',
      );
    }

    const feeBase = Number(feeBaseAmount);
    if (!Number.isFinite(feeBase) || feeBase < 0) {
      throw new BadRequestError('feeBaseAmount must be a non-negative number');
    }

    const result = await createPerformerCancellationPenalty({
      performerUid: String(performerUid),
      taskId: String(taskId),
      escrowId: escrowId ? String(escrowId) : null,
      taskStartDate: new Date(taskStartDate),
      cancelledAt: new Date(),
      feeBaseAmount: feeBase,
      reason: typeof reason === 'string' ? reason : undefined,
      taskTitle: typeof taskTitle === 'string' ? taskTitle : undefined,
    });

    if (!result.success) {
      throw new BadRequestError(result.error || 'Failed to create performer penalty');
    }

    res.json({ success: true, skipped: Boolean(result.skipped), penalty: result.penalty });
  }

  /**
   * GET /api/v1/payment/razorpay-key
   * Public: publishable Key ID for client checkout only (never expose key secret).
   */
  static async getRazorpayKeyId(req: Request, res: Response): Promise<void> {
    const uid = String(req.headers['x-user-id'] || '').trim();
    const paymentEnvironment = await resolvePaymentEnvironment(uid);
    res.json({ keyId: paymentKeys[paymentEnvironment], paymentEnvironment });
  }
}
