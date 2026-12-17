import assert from 'node:assert/strict';
import test from 'node:test';
import { bookNowPaymentDatabaseContexts } from './bookNowPaymentDatabaseContexts';

test('production recovery scans test and live databases when enabled', () => {
  assert.deepEqual(
    bookNowPaymentDatabaseContexts({
      NODE_ENV: 'production',
      USE_DEV_POSTGRES: 'false',
      BOOK_NOW_PENDING_PAYMENT_RECOVERY_ENABLED: 'true',
    }),
    [
      { databaseEnvironment: 'development', paymentEnvironment: 'test' },
      { databaseEnvironment: 'production', paymentEnvironment: 'live' },
    ],
  );
});

test('a local dev database configuration never scans production', () => {
  assert.deepEqual(
    bookNowPaymentDatabaseContexts({
      NODE_ENV: 'production',
      USE_DEV_POSTGRES: 'true',
      BOOK_NOW_PENDING_PAYMENT_RECOVERY_ENABLED: 'true',
    }),
    [{ databaseEnvironment: 'development', paymentEnvironment: 'test' }],
  );
});

test('recovery-disabled production scans only its selected live database', () => {
  assert.deepEqual(
    bookNowPaymentDatabaseContexts({
      NODE_ENV: 'production',
      USE_DEV_POSTGRES: 'false',
      BOOK_NOW_PENDING_PAYMENT_RECOVERY_ENABLED: 'false',
    }),
    [{ databaseEnvironment: 'production', paymentEnvironment: 'live' }],
  );
});
