import Razorpay from 'razorpay';
import { validateEnv } from './env';
import { UserServiceClient } from '../clients/UserServiceClient';
import { getCurrentPaymentEnvironment } from './prisma';

export type PaymentEnvironment = 'live' | 'test';

const env = validateEnv();

const liveKeyId = env.RAZORPAY_LIVE_KEY_ID || '';
const liveKeySecret = env.RAZORPAY_LIVE_KEY_SECRET || '';
const testKeyId = env.RAZORPAY_TEST_KEY_ID || '';
const testKeySecret = env.RAZORPAY_TEST_KEY_SECRET || '';

export const paymentSecrets: Record<PaymentEnvironment, string> = {
  live: liveKeySecret,
  test: testKeySecret,
};

export const paymentClients: Record<PaymentEnvironment, Razorpay | null> = {
  live: liveKeyId && liveKeySecret
    ? new Razorpay({ key_id: liveKeyId, key_secret: liveKeySecret })
    : null,
  test: testKeyId && testKeySecret
    ? new Razorpay({ key_id: testKeyId, key_secret: testKeySecret })
    : null,
};

export const paymentKeys: Record<PaymentEnvironment, string> = {
  live: liveKeyId,
  test: testKeyId,
};

export function assertPaymentKeyIdMatchesEnvironment(
  environment: PaymentEnvironment,
  keyId: string,
): void {
  const expectedPrefix = environment === 'test' ? 'rzp_test_' : 'rzp_live_';
  if (!keyId.startsWith(expectedPrefix)) {
    throw new Error(`Razorpay ${environment} key ID must start with "${expectedPrefix}"`);
  }
}

export async function resolvePaymentEnvironment(uid?: string | null): Promise<PaymentEnvironment> {
  const normalizedUid = uid?.trim();
  const uidPresent = !!normalizedUid;

  const contextEnvironment = getCurrentPaymentEnvironment(normalizedUid);
  if (contextEnvironment) return contextEnvironment;

  if (!uidPresent) {
    if (!testKeyId || !testKeySecret) return 'live';
    console.log('[PAYMENT DEBUG] UID missing, defaulting to test environment');
    return 'test';
  }

  const isTester = await UserServiceClient.getPaymentTesterStatus(normalizedUid);
  if (isTester && (!testKeyId || !testKeySecret)) {
    throw new Error(
      'Payment test mode is enabled, but Razorpay test credentials are not configured. Payment was not started.',
    );
  }

  const environment: PaymentEnvironment = isTester ? 'test' : 'live';
  console.log('[PAYMENT DEBUG] Environment selected', {
    uidPresent,
    isPaymentTester: isTester,
    paymentEnvironment: environment,
  });
  return environment;
}

export function getPaymentClient(environment: PaymentEnvironment): Razorpay {
  const client = paymentClients[environment];
  if (!client) throw new Error(`Razorpay ${environment} credentials are not configured`);
  assertPaymentKeyIdMatchesEnvironment(environment, paymentKeys[environment]);
  return client;
}

export function normalizePaymentEnvironment(value: unknown): PaymentEnvironment {
  return String(value || '').toLowerCase() === 'test' ? 'test' : 'live';
}

export function getWebhookSecret(environment: PaymentEnvironment): string {
  if (environment === 'test') return env.RAZORPAY_TEST_WEBHOOK_SECRET || '';
  return env.RAZORPAY_LIVE_WEBHOOK_SECRET || env.RAZORPAY_WEBHOOK_SECRET || '';
}