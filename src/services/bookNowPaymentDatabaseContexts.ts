import type { PaymentDatabaseEnvironment } from '../config/env';

export type BookNowPaymentDatabaseContext = {
  databaseEnvironment: PaymentDatabaseEnvironment;
  paymentEnvironment: 'live' | 'test';
};

const developmentContext: BookNowPaymentDatabaseContext = {
  databaseEnvironment: 'development',
  paymentEnvironment: 'test',
};

const productionContext: BookNowPaymentDatabaseContext = {
  databaseEnvironment: 'production',
  paymentEnvironment: 'live',
};

export function bookNowPaymentDatabaseContexts(
  env: Record<string, string | undefined> = process.env,
): BookNowPaymentDatabaseContext[] {
  const useDevelopmentDatabase = ['true', '1'].includes(
    String(env.USE_DEV_POSTGRES || '').toLowerCase(),
  );
  if (useDevelopmentDatabase) return [developmentContext];

  const recoveryEnabled =
    String(env.BOOK_NOW_PENDING_PAYMENT_RECOVERY_ENABLED || '').toLowerCase() ===
    'true';
  const isProduction = String(env.NODE_ENV || '').toLowerCase() === 'production';
  return isProduction && recoveryEnabled
    ? [developmentContext, productionContext]
    : [productionContext];
}
