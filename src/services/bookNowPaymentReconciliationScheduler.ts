import cron from 'node-cron';
import logger from '../config/logger';
import { isPostgresConnected } from '../config/database';
import { runWithPaymentDatabase } from '../config/prisma';
import { reconcileCapturedBookNowCallbacks } from './bookNowPaymentCallbackQueue';
import {
  pendingBookNowPaymentRecoveryEnabled,
  reconcilePendingBookNowPayments,
} from './bookNowPendingPaymentRecovery';

let running = false;
let task: ReturnType<typeof cron.schedule> | null = null;

function intervalMinutes(): number {
  const parsed = Number.parseInt(
    String(process.env.BOOK_NOW_PAYMENT_RECONCILIATION_INTERVAL_MINUTES ?? ''),
    10,
  );
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 59 ? parsed : 10;
}

export function bookNowPaymentReconciliationEnabled(): boolean {
  return String(process.env.BOOK_NOW_PAYMENT_RECONCILIATION_ENABLED ?? 'true')
    .toLowerCase() !== 'false';
}

export async function runBookNowPaymentReconciliationOnce(): Promise<{
  skipped: boolean;
  reconciled?: {
    scanned: number;
    enqueued: number;
    retried: number;
    exhausted: number;
    financialErrors: number;
    pendingScanned?: number;
    verifiedCaptured?: number;
    verificationErrors?: number;
  };
  error?: string;
}> {
  if (running) return { skipped: true };
  if (!isPostgresConnected()) return { skipped: true };
  running = true;
  try {
    const reconciled = await reconcileCapturedBookNowCallbacks(50);
    let pendingRecovery:
      | Awaited<ReturnType<typeof reconcilePendingBookNowPayments>>
      | undefined;
    if (pendingBookNowPaymentRecoveryEnabled()) {
      const useDevelopmentDatabase = ['true', '1'].includes(
        String(process.env.USE_DEV_POSTGRES || '').toLowerCase(),
      );
      pendingRecovery = await runWithPaymentDatabase(
        useDevelopmentDatabase ? 'development' : 'production',
        useDevelopmentDatabase ? 'test' : 'live',
        undefined,
        () => reconcilePendingBookNowPayments(10),
      );
    }
    if (
      reconciled.enqueued ||
      reconciled.retried ||
      reconciled.exhausted ||
      reconciled.financialErrors ||
      pendingRecovery?.verifiedCaptured ||
      pendingRecovery?.errors
    ) {
      logger.warn('[BookNowPaymentReconciliation] Run complete', {
        ...reconciled,
        pendingRecovery,
      });
    }
    if (pendingRecovery?.scanned) {
      logger.info('[BookNowPendingPaymentRecovery] Scan complete', {
        scanned: pendingRecovery.scanned,
        verifiedCaptured: pendingRecovery.verifiedCaptured,
        errors: pendingRecovery.errors,
      });
    }
    return {
      skipped: false,
      reconciled: {
        ...reconciled,
        pendingScanned: pendingRecovery?.scanned || 0,
        verifiedCaptured: pendingRecovery?.verifiedCaptured || 0,
        verificationErrors: pendingRecovery?.errors || 0,
      },
    };
  } catch (error: any) {
    logger.error('[BookNowPaymentReconciliation] Run failed', {
      error: error?.message || String(error),
    });
    return { skipped: false, error: error?.message || String(error) };
  } finally {
    running = false;
  }
}

export function startBookNowPaymentReconciliationScheduler(): void {
  if (!bookNowPaymentReconciliationEnabled()) {
    logger.info(
      '[BookNowPaymentReconciliation] Disabled (BOOK_NOW_PAYMENT_RECONCILIATION_ENABLED=false)',
    );
    return;
  }
  if (task) return;
  const minutes = pendingBookNowPaymentRecoveryEnabled() ? 1 : intervalMinutes();
  task = cron.schedule(`*/${minutes} * * * *`, () => {
    void runBookNowPaymentReconciliationOnce();
  });
  logger.info('[BookNowPaymentReconciliation] Scheduler started', {
    intervalMinutes: minutes,
  });
}

export function stopBookNowPaymentReconciliationScheduler(): void {
  task?.stop();
  task = null;
}
