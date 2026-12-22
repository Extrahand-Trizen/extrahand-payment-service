import axios from 'axios';
import crypto from 'crypto';
import { validateEnv } from '../config/env';
import logger from '../config/logger';

type RazorpayXAuth = {
  username: string;
  password: string;
  accountNumber: string;
};

function getRazorpayXAuth(options?: { usePaymentTestCredentials?: boolean }): RazorpayXAuth {
  const env = validateEnv();

  const usePaymentTestCredentials = options?.usePaymentTestCredentials === true;
  const username = usePaymentTestCredentials
    ? env.RAZORPAY_TEST_KEY_ID
    : env.RAZORPAYX_KEY_ID || env.RAZORPAY_LIVE_KEY_ID;
  const password = usePaymentTestCredentials
    ? env.RAZORPAY_TEST_KEY_SECRET
    : env.RAZORPAYX_KEY_SECRET || env.RAZORPAY_LIVE_KEY_SECRET;
  const accountNumber = env.RAZORPAYX_ACCOUNT_NUMBER || env.RAZORPAY_ACCOUNT_NUMBER;

  if (!username || !password || !accountNumber) {
    throw new Error('RazorpayX credentials are not configured correctly');
  }

  return { username, password, accountNumber };
}

export async function createRazorpayXPayout(params: {
  fundAccountId: string;
  amountInPaise: number;
  referenceId: string;
  narration: string;
  mode?: 'IMPS' | 'NEFT' | 'RTGS' | 'UPI';
  usePaymentTestCredentials?: boolean;
}): Promise<{
  id: string;
  status: string;
  amount: number;
  referenceId?: string;
  failureReason?: string;
}> {
  const auth = getRazorpayXAuth({
    usePaymentTestCredentials: params.usePaymentTestCredentials,
  });

  const idempotencyKey = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        fundAccountId: params.fundAccountId,
        amountInPaise: params.amountInPaise,
        referenceId: params.referenceId,
        narration: params.narration,
        mode: params.mode || 'IMPS',
      })
    )
    .digest('hex')
    .slice(0, 32); // 4-36 chars, hex is allowed

  const response = await axios.post(
    'https://api.razorpay.com/v1/payouts',
    {
      account_number: auth.accountNumber,
      fund_account_id: params.fundAccountId,
      amount: params.amountInPaise,
      currency: 'INR',
      mode: params.mode || 'IMPS',
      purpose: 'payout',
      queue_if_low_balance: true,
      reference_id: params.referenceId,
      narration: params.narration,
    },
    {
      auth: {
        username: auth.username,
        password: auth.password,
      },
      headers: {
        // RazorpayX requires idempotency key for payout creation (avoids rejects on retries).
        'X-Payout-Idempotency': idempotencyKey,
      },
      timeout: 20000,
    }
  );

  logger.info('RazorpayX payout created', {
    payoutId: response.data.id,
    status: response.data.status,
    referenceId: response.data.reference_id,
    mode: response.data.mode || params.mode || 'IMPS',
  });

  return {
    id: response.data.id,
    status: response.data.status,
    amount: response.data.amount,
    referenceId: response.data.reference_id,
    failureReason:
      response.data.failure_reason ||
      response.data.error_description ||
      response.data.error_reason ||
      response.data.rejection_reason,
  };
}

export async function getRazorpayXPayoutStatus(
  payoutId: string,
  options?: { usePaymentTestCredentials?: boolean },
): Promise<{
  id: string;
  status: string;
  amount?: number;
  referenceId?: string;
  failureReason?: string;
  processedAt?: string;
}> {
  const auth = getRazorpayXAuth({
    usePaymentTestCredentials: options?.usePaymentTestCredentials,
  });

  const response = await axios.get(`https://api.razorpay.com/v1/payouts/${payoutId}`, {
    auth: {
      username: auth.username,
      password: auth.password,
    },
    timeout: 20000,
    headers: {
      'Content-Type': 'application/json',
    },
  });

  return {
    id: response.data.id || payoutId,
    status: response.data.status,
    amount: response.data.amount,
    referenceId: response.data.reference_id,
    failureReason:
      response.data.failure_reason ||
      response.data.error_description ||
      response.data.error_reason ||
      response.data.rejection_reason,
    processedAt: response.data.processed_at || response.data.completed_at,
  };
}
