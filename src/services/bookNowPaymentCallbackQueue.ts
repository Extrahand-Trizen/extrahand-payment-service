import { Prisma } from '@prisma/client';
import { prisma, runWithPaymentDatabase } from '../config/prisma';
import logger from '../config/logger';
import { TaskServiceClient } from '../clients/TaskServiceClient';
import { repairCapturedPaymentRecords } from './capturedPaymentRecordService';
import { bookNowPaymentDatabaseContexts } from './bookNowPaymentDatabaseContexts';

const JOB_TYPE = 'book_now_payment_captured_callback';
const MAX_ATTEMPTS = 10;
const CLAIM_STALE_MS = 2 * 60 * 1000;
const BASE_RETRY_MS = 10 * 1000;
const MAX_RETRY_MS = 15 * 60 * 1000;

type CallbackParams = {
  bookingOrderId: string;
  escrowId: string;
  razorpayOrderId: string;
  taskId: string;
  razorpayPaymentId?: string;
};

type TaskServiceCaptureResult = {
  success?: boolean;
  bookingOrderId?: string;
  paymentConfirmationStatus?: string;
  expectedBookingLines?: number;
  requiredTaskCount?: number;
  deferredLineCount?: number;
  materializedTaskCount?: number;
  allRequiredLinesMaterialized?: boolean;
  taskIds?: string[];
  taskLines?: Array<{
    checkoutLineIndex: number;
    bookingItemId: string;
    taskId: string;
  }>;
  tasks?: unknown[];
  error?: string;
};

export function callbackJobId(escrowId: string): string {
  return `book_now_payment_captured_${escrowId}`;
}

export function isConfirmedTaskServiceCaptureResult(
  result: TaskServiceCaptureResult,
  expectedBookingOrderId?: string,
): boolean {
  const expectedBookingLines = Number(result.expectedBookingLines);
  const requiredTaskCount = Number(result.requiredTaskCount);
  const deferredLineCount = Number(result.deferredLineCount);
  const materializedTaskCount = Number(result.materializedTaskCount);
  return (
    result.success === true &&
    result.paymentConfirmationStatus === 'captured' &&
    typeof result.bookingOrderId === 'string' &&
    (!expectedBookingOrderId || result.bookingOrderId === expectedBookingOrderId) &&
    Number.isSafeInteger(expectedBookingLines) &&
    expectedBookingLines >= 0 &&
    Number.isSafeInteger(requiredTaskCount) &&
    requiredTaskCount >= 0 &&
    Number.isSafeInteger(deferredLineCount) &&
    deferredLineCount >= 0 &&
    requiredTaskCount + deferredLineCount === expectedBookingLines &&
    Number.isSafeInteger(materializedTaskCount) &&
    materializedTaskCount === requiredTaskCount &&
    Array.isArray(result.taskIds) &&
    result.taskIds.length === materializedTaskCount &&
    Array.isArray(result.taskLines) &&
    result.taskLines.length >= materializedTaskCount &&
    Array.isArray(result.tasks) &&
    result.tasks.length === materializedTaskCount &&
    result.allRequiredLinesMaterialized === true
  );
}

export function reconciliationAttemptCount(payload: unknown): number {
  if (!payload || typeof payload !== 'object') return 0;
  const count = Number((payload as Record<string, unknown>).reconciliationAttemptCount);
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function errorDetails(error: unknown): { status: number; message: string } {
  const candidate = error as {
    response?: { status?: number; data?: { error?: unknown; message?: unknown } };
    message?: unknown;
  };
  const status = Number(candidate?.response?.status) || 0;
  const message = String(
    candidate?.response?.data?.error ||
      candidate?.response?.data?.message ||
      candidate?.message ||
      'Task service callback failed',
  )
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 500);
  return { status, message };
}

async function processCallbackJob(jobId: string): Promise<void> {
  const now = new Date();
  const claimed = await prisma.jobQueue.updateMany({
    where: {
      jobId,
      jobType: JOB_TYPE,
      OR: [
        { status: 'pending', nextRetryAt: { lte: now } },
        { status: 'processing', updatedAt: { lt: new Date(now.getTime() - CLAIM_STALE_MS) } },
      ],
    },
    data: { status: 'processing', attemptCount: { increment: 1 } },
  });
  if (claimed.count === 0) return;

  const job = await prisma.jobQueue.findUnique({ where: { jobId } });
  const payload = job?.payload as CallbackParams | null;
  if (!job || !payload?.bookingOrderId || !payload.escrowId || !payload.razorpayOrderId || !payload.taskId) {
    await prisma.jobQueue.update({
      where: { jobId },
      data: { status: 'failed', lastError: 'Invalid captured-payment callback payload', completedAt: new Date() },
    });
    return;
  }

  try {
    const result = await TaskServiceClient.notifyBookingPaymentCaptured(payload);
    if (!isConfirmedTaskServiceCaptureResult(result, payload.bookingOrderId)) {
      throw new Error(result.error || 'Task service did not confirm booking materialization');
    }

    if (result.taskIds?.length) {
      const resolvedTaskId = result.taskIds[0].trim();
      const escrow = await prisma.escrow.findUnique({
        where: { escrowId: payload.escrowId },
      });

      if (resolvedTaskId && escrow && resolvedTaskId !== payload.taskId) {
        const oldMetadata =
          escrow.metadata && typeof escrow.metadata === 'object' && !Array.isArray(escrow.metadata)
            ? (escrow.metadata as Record<string, unknown>)
            : {};
        const oldLineItems = Array.isArray(oldMetadata.bookNowLineItems)
          ? oldMetadata.bookNowLineItems
          : [];
        const tasksByLineIndex = new Map(
          (result.taskLines || []).map((line) => [line.checkoutLineIndex, line.taskId]),
        );
        const usePositionalLineIndexes =
          result.deferredLineCount === 0 &&
          oldLineItems.length === result.taskLines?.length;
        const updatedLineItems = oldLineItems.map((item, index) => {
          const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
          const checkoutLineIndex = Number.isSafeInteger(row.checkoutLineIndex)
            ? Number(row.checkoutLineIndex)
            : usePositionalLineIndexes
              ? index
              : -1;
          const lineTaskId = String(tasksByLineIndex.get(checkoutLineIndex) || '').trim();
          return lineTaskId && lineTaskId !== payload.taskId ? { ...row, taskId: lineTaskId } : row;
        });

        await prisma.escrow.update({
          where: { id: escrow.id },
          data: {
            taskId: resolvedTaskId,
            metadata: { ...oldMetadata, bookNowLineItems: updatedLineItems } as Prisma.InputJsonValue,
          },
        });
        await Promise.all([
          prisma.transaction.updateMany({
            where: {
              OR: [
                { razorpayOrderId: payload.razorpayOrderId },
                { taskId: payload.taskId },
                ...(escrow.razorpayPaymentId ? [{ razorpayPaymentId: escrow.razorpayPaymentId }] : []),
              ],
            },
            data: { taskId: resolvedTaskId },
          }),
          prisma.ledger.updateMany({
            where: { escrowId: escrow.id },
            data: { taskId: resolvedTaskId },
          }),
        ]);
      }
    }

    await prisma.jobQueue.update({
      where: { jobId },
      data: { status: 'completed', completedAt: new Date(), lastError: null },
    });
  } catch (error) {
    const { status, message } = errorDetails(error);
    const latestJob = await prisma.jobQueue.findUnique({ where: { jobId } });
    const attemptCount = latestJob?.attemptCount ?? MAX_ATTEMPTS;
    const permanent =
      status >= 400 &&
      status < 500 &&
      ![408, 409, 425, 429].includes(status);
    if (permanent || attemptCount >= (latestJob?.maxAttempts ?? MAX_ATTEMPTS)) {
      await prisma.jobQueue.update({
        where: { jobId },
        data: { status: 'failed', lastError: message, completedAt: new Date() },
      });
      logger.error('Book Now payment callback requires reconciliation', {
        jobId,
        bookingOrderId: payload.bookingOrderId,
        attemptCount,
        status,
        error: message,
      });
      return;
    }

    const retryDelay = Math.min(BASE_RETRY_MS * 2 ** Math.max(0, attemptCount - 1), MAX_RETRY_MS);
    await prisma.jobQueue.update({
      where: { jobId },
      data: {
        status: 'pending',
        lastError: message,
        nextRetryAt: new Date(Date.now() + retryDelay),
      },
    });
    logger.warn('Book Now payment callback retry scheduled', {
      jobId,
      bookingOrderId: payload.bookingOrderId,
      attemptCount,
      retryDelay,
      status,
      error: message,
    });
  }
}

export async function enqueueBookNowPaymentCapturedCallback(
  params: CallbackParams,
): Promise<void> {
  const jobId = callbackJobId(params.escrowId);
  let job = await prisma.jobQueue.findUnique({ where: { jobId } });
  if (!job) {
    try {
      job = await prisma.jobQueue.create({
        data: {
          jobId,
          jobType: JOB_TYPE,
          entityType: 'escrow',
          entityId: params.escrowId,
          payload: params as Prisma.InputJsonValue,
          status: 'pending',
          maxAttempts: MAX_ATTEMPTS,
          nextRetryAt: new Date(),
          priority: 10,
        },
      });
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'P2002'
      ) {
        throw error;
      }
      job = await prisma.jobQueue.findUnique({ where: { jobId } });
    }
  }
  if (!job) throw new Error('Book Now payment callback job could not be persisted');
  if (job.status === 'completed' || job.status === 'failed') return;

  const existingPayload =
    job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload)
      ? (job.payload as Record<string, unknown>)
      : {};
  const reconciliationAttemptCount =
    Number(existingPayload.reconciliationAttemptCount) || 0;
  await prisma.jobQueue.update({
    where: { jobId },
    data: {
      payload: { ...existingPayload, ...params, reconciliationAttemptCount } as Prisma.InputJsonValue,
    },
  });
  if (job.status !== 'pending') return;

  void processCallbackJob(jobId).catch((error) => {
    logger.error('Book Now payment callback worker failed unexpectedly', {
      jobId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

const MAX_RECONCILIATION_ATTEMPTS = 3;
const RECONCILIATION_CURSOR_KEY = 'book_now_payment_callback_reconciliation_cursor';

export async function reconcileCapturedBookNowCallbacks(limit = 50): Promise<{
  scanned: number;
  enqueued: number;
  retried: number;
  exhausted: number;
  financialErrors: number;
}> {
  const boundedLimit =
    Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 250) : 50;
  const checkpoint = await prisma.systemConfig.findUnique({
    where: { configKey: RECONCILIATION_CURSOR_KEY },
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
      paymentStatus: 'captured',
      status: 'held',
      OR: [
        { bookingOrderId: { not: null } },
        { taskId: { startsWith: 'booknow-pending-' } },
      ],
      ...(hasCursor
        ? {
            OR: [
              { createdAt: { gt: cursorCreatedAt } },
              { createdAt: cursorCreatedAt, id: { gt: cursorId } },
            ],
          }
        : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: boundedLimit,
  });

  let enqueued = 0;
  let retried = 0;
  let exhausted = 0;
  let financialErrors = 0;
  for (const candidate of escrows) {
    let escrow = candidate;
    try {
      const repaired = await repairCapturedPaymentRecords(escrow);
      escrow = repaired.escrow;
    } catch (error) {
      financialErrors += 1;
      logger.error('[BookNowCallbackReconciliation] Captured payment records need repair', {
        escrowId: candidate.escrowId,
        razorpayOrderId: candidate.razorpayOrderId,
        bookingOrderId: candidate.bookingOrderId,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const metadata =
      escrow.metadata && typeof escrow.metadata === 'object' && !Array.isArray(escrow.metadata)
        ? (escrow.metadata as Record<string, unknown>)
        : {};
    const bookingOrderId = String(
      escrow.bookingOrderId ||
        metadata.bookingOrderId ||
        (escrow.taskId.startsWith('booknow-pending-')
          ? escrow.taskId.slice('booknow-pending-'.length)
          : ''),
    ).trim();
    if (!bookingOrderId) {
      financialErrors += 1;
      logger.error('[BookNowCallbackReconciliation] Captured Book Now escrow has no booking linkage', {
        escrowId: escrow.escrowId,
        razorpayOrderId: escrow.razorpayOrderId,
      });
      continue;
    }
    const params: CallbackParams = {
      bookingOrderId,
      escrowId: escrow.escrowId,
      razorpayOrderId: escrow.razorpayOrderId,
      taskId: escrow.taskId,
      ...(escrow.razorpayPaymentId ? { razorpayPaymentId: escrow.razorpayPaymentId } : {}),
    };
    const jobId = callbackJobId(escrow.escrowId);
    const job = await prisma.jobQueue.findUnique({ where: { jobId } });
    if (!job) {
      await enqueueBookNowPaymentCapturedCallback(params);
      enqueued += 1;
      continue;
    }
    if (job.status === 'completed') continue;
    if (job.status !== 'failed') continue;

    const count = reconciliationAttemptCount(job.payload);
    if (count >= MAX_RECONCILIATION_ATTEMPTS) {
      exhausted += 1;
      logger.error('[BookNowCallbackReconciliation] Callback permanently unresolved', {
        jobId,
        bookingOrderId,
        escrowId: escrow.escrowId,
        reconciliationAttemptCount: count,
      });
      continue;
    }

    const reconciledPayload = {
      ...params,
      reconciliationAttemptCount: count + 1,
    };
    const claimed = await prisma.jobQueue.updateMany({
      where: { jobId, status: 'failed' },
      data: {
        payload: reconciledPayload as Prisma.InputJsonValue,
        status: 'pending',
        attemptCount: 0,
        lastError: null,
        nextRetryAt: new Date(),
        completedAt: null,
      },
    });
    if (claimed.count === 1) {
      retried += 1;
      void processCallbackJob(jobId).catch((error) => {
        logger.error('[BookNowCallbackReconciliation] Retry failed unexpectedly', {
          jobId,
          error: error instanceof Error ? error.message : String(error),
        });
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
    where: { configKey: RECONCILIATION_CURSOR_KEY },
    create: {
      configKey: RECONCILIATION_CURSOR_KEY,
      configValue: nextCursor as Prisma.InputJsonValue,
      description: 'Cursor for paginated Book Now payment callback reconciliation',
      category: 'reconciliation',
    },
    update: { configValue: nextCursor as Prisma.InputJsonValue },
  });

  return { scanned: escrows.length, enqueued, retried, exhausted, financialErrors };
}

let workerTimer: ReturnType<typeof setInterval> | null = null;
let workerRunning = false;

export function startBookNowPaymentCallbackWorker(): void {
  if (workerTimer) return;
  workerTimer = setInterval(() => {
    if (workerRunning) return;
    workerRunning = true;
    void (async () => {
      try {
        const pollDueJobs = async () => {
          const dueJobs = await prisma.jobQueue.findMany({
            where: {
              jobType: JOB_TYPE,
              OR: [
                { status: 'pending', nextRetryAt: { lte: new Date() } },
                { status: 'processing', updatedAt: { lt: new Date(Date.now() - CLAIM_STALE_MS) } },
              ],
            },
            orderBy: [{ priority: 'desc' }, { nextRetryAt: 'asc' }],
            take: 25,
            select: { jobId: true },
          });
          await Promise.all(dueJobs.map(({ jobId }) => processCallbackJob(jobId)));
        };
        for (const context of bookNowPaymentDatabaseContexts()) {
          try {
            await runWithPaymentDatabase(
              context.databaseEnvironment,
              context.paymentEnvironment,
              undefined,
              pollDueJobs,
            );
          } catch (error) {
            logger.error('Book Now payment callback queue poll failed', {
              databaseEnvironment: context.databaseEnvironment,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } catch (error) {
        logger.error('Book Now payment callback queue poll failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        workerRunning = false;
      }
    })();
  }, 15_000);
  workerTimer.unref?.();
}

export function stopBookNowPaymentCallbackWorker(): void {
  if (!workerTimer) return;
  clearInterval(workerTimer);
  workerTimer = null;
}
