import cron from 'node-cron';
import logger from '../config/logger';
import { isPostgresConnected } from '../config/database';
import { runWithPaymentDatabase } from '../config/prisma';
import { reconcileCapturedBookNowCallbacks } from './bookNowPaymentCallbackQueue';
import {
  pendingBookNowPaymentRecoveryEnabled,
  reconcilePendingBookNowPayments,
} from './bookNowPendingPaymentRecovery';
import { bookNowPaymentDatabaseContexts } from './bookNowPaymentDatabaseContexts';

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
    const total = {
      scanned: 0,
      enqueued: 0,
      retried: 0,
      exhausted: 0,
      financialErrors: 0,
      pendingScanned: 0,
      verifiedCaptured: 0,
      verificationErrors: 0,
    };
    const contexts = bookNowPaymentDatabaseContexts();
    let completedContexts = 0;
    let lastError = '';

    for (const context of contexts) {
      try {
        const result = await runWithPaymentDatabase(
          context.databaseEnvironment,
          context.paymentEnvironment,
          undefined,
          async () => {
            const reconciled = await reconcileCapturedBookNowCallbacks(50);
            const pendingRecovery = pendingBookNowPaymentRecoveryEnabled()
              ? await reconcilePendingBookNowPayments(10)
              : undefined;
            return { reconciled, pendingRecovery };
          },
        );
        completedContexts += 1;
        total.scanned += result.reconciled.scanned;
        total.enqueued += result.reconciled.enqueued;
        total.retried += result.reconciled.retried;
        total.exhausted += result.reconciled.exhausted;
        total.financialErrors += result.reconciled.financialErrors;
        total.pendingScanned += result.pendingRecovery?.scanned || 0;
        total.verifiedCaptured += result.pendingRecovery?.verifiedCaptured || 0;
        total.verificationErrors += result.pendingRecovery?.errors || 0;

        if (result.pendingRecovery?.scanned) {
          logger.info('[BookNowPendingPaymentRecovery] Scan complete', {
            databaseEnvironment: context.databaseEnvironment,
            ...result.pendingRecovery,
          });
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        logger.error('[BookNowPaymentReconciliation] Database scan failed', {
          databaseEnvironment: context.databaseEnvironment,
          error: lastError,
        });
      }
    }

    if (completedContexts === 0) {
      return { skipped: false, error: lastError || 'No payment database scan completed' };
    }
    if (
      total.enqueued ||
      total.retried ||
      total.exhausted ||
      total.financialErrors ||
      total.verifiedCaptured ||
      total.verificationErrors
    ) {
      logger.warn('[BookNowPaymentReconciliation] Run complete', total);
    }
    return {
      skipped: false,
      reconciled: total,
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
