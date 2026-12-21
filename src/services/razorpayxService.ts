import axios, { AxiosResponse } from 'axios';
import crypto from 'crypto';
import { validateEnv } from '../config/env';
import logger from '../config/logger';
import { redactSensitiveLogValues } from '../utils/logRedaction';

/** Razorpay Contacts API expects E.164; Indian numbers often arrive as 10 digits without +91 */
export function normalizeIndianPhoneForRazorpay(input?: string): string | undefined {
  if (!input?.trim()) return undefined;
  const raw = input.trim();
  if (raw.startsWith('+')) return raw;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return raw;
}

export type RazorpayApiErrorInfo = {
  message: string;
  /** True when Razorpay returned 4xx (user-fixable / validation) */
  isClientError: boolean;
  httpStatus?: number;
};

/** Turn axios + Razorpay JSON body into a message; avoid generic "Request failed with status code 400". */
export function parseRazorpayApiError(error: unknown): RazorpayApiErrorInfo {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    const data = error.response?.data as Record<string, unknown> | undefined;
    let message = '';

    if (data && typeof data === 'object') {
      const errObj = data.error;
      if (typeof errObj === 'string') {
        message = errObj;
      } else if (errObj && typeof errObj === 'object') {
        const e = errObj as Record<string, unknown>;
        const desc = e.description;
        const reason = e.reason;
        const code = e.code;
        if (typeof desc === 'string') message = desc;
        else if (typeof reason === 'string') message = reason;
        else if (typeof code === 'string') message = code;
      }
      if (!message && typeof data.message === 'string') message = data.message;
    }

    if (!message) {
      message = error.message;
    }

    const isClientError = typeof status === 'number' && status >= 400 && status < 500;
    return { message, isClientError, httpStatus: status };
  }

  if (error instanceof Error) {
    return { message: error.message, isClientError: false };
  }

  return { message: 'Failed to communicate with Razorpay', isClientError: false };
}

type RazorpayXAuth = {
  username: string;
  password: string;
  accountNumber: string;
};

function getRequestId(headers?: Record<string, unknown>): string | undefined {
  const value = headers?.['x-razorpay-request-id'] ?? headers?.['x-request-id'];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function getRazorpayErrorLogDetails(
  error: unknown,
  sensitiveValues: Array<string | undefined>,
): {
  httpStatus?: number;
  razorpayErrorCode?: string;
  errorDescription: string;
  requestId?: string;
} {
  const axiosError = axios.isAxiosError(error) ? error : undefined;
  const responseData = axiosError?.response?.data;
  const data =
    responseData && typeof responseData === 'object'
      ? (responseData as Record<string, unknown>)
      : undefined;
  const razorpayError =
    data?.error && typeof data.error === 'object'
      ? (data.error as Record<string, unknown>)
      : undefined;
  const description =
    (typeof razorpayError?.description === 'string' && razorpayError.description) ||
    (typeof razorpayError?.reason === 'string' && razorpayError.reason) ||
    (typeof data?.message === 'string' && data.message) ||
    (error instanceof Error ? error.message : 'Unknown Razorpay error');

  return {
    httpStatus: axiosError?.response?.status,
    razorpayErrorCode:
      typeof razorpayError?.code === 'string' ? razorpayError.code : undefined,
    errorDescription: redactSensitiveLogValues(description, sensitiveValues),
    requestId: getRequestId(
      axiosError?.response?.headers as Record<string, unknown> | undefined,
    ),
  };
}

async function sendRazorpayXRequest<T>(
  operation: string,
  url: string,
  correlationId: string,
  sensitiveValues: Array<string | undefined>,
  execute: (auth: RazorpayXAuth) => Promise<AxiosResponse<T>>,
): Promise<AxiosResponse<T>> {
  const startedAt = Date.now();
  const context = {
    provider: 'razorpayx',
    operation,
    correlationId,
    url,
  };

  logger.info('RazorpayX request initiated', {
    ...context,
    event: 'request_initiated',
  });

  try {
    const response = await execute(getRazorpayXAuth());
    logger.info('RazorpayX request succeeded', {
      ...context,
      event: 'request_succeeded',
      httpStatus: response.status,
      requestId: getRequestId(
        response.headers as Record<string, unknown> | undefined,
      ),
      durationMs: Date.now() - startedAt,
    });
    return response;
  } catch (error: unknown) {
    logger.error('RazorpayX request failed', {
      ...context,
      event: 'request_failed',
      ...getRazorpayErrorLogDetails(error, sensitiveValues),
      durationMs: Date.now() - startedAt,
    });
    throw error;
  }
}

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

export async function createRazorpayXContact(params: {
  name: string;
  email?: string;
  phone?: string;
  referenceId: string;
  correlationId: string;
}): Promise<{ id: string }> {
  const payload: Record<string, unknown> = {
    name: params.name,
    type: 'employee',
    reference_id: params.referenceId,
    notes: {
      source: 'extrahand',
    },
  };

  if (params.email) payload.email = params.email;
  const phoneNorm = normalizeIndianPhoneForRazorpay(params.phone);
  if (phoneNorm) payload.contact = phoneNorm;

  const response = await sendRazorpayXRequest(
    'create_contact',
    'https://api.razorpay.com/v1/contacts',
    params.correlationId,
    [params.name, params.email, params.phone, phoneNorm, params.referenceId],
    (auth) =>
      axios.post('https://api.razorpay.com/v1/contacts', payload, {
        auth: {
          username: auth.username,
          password: auth.password,
        },
        timeout: 20000,
      }),
  );

  return { id: response.data.id };
}

export async function createRazorpayXFundAccount(params: {
  contactId: string;
  accountHolderName: string;
  ifscCode: string;
  accountNumber: string;
  correlationId: string;
}): Promise<{ id: string }> {
  const response = await sendRazorpayXRequest(
    'create_fund_account',
    'https://api.razorpay.com/v1/fund_accounts',
    params.correlationId,
    [params.accountHolderName, params.ifscCode, params.accountNumber],
    (auth) =>
      axios.post(
        'https://api.razorpay.com/v1/fund_accounts',
        {
          contact_id: params.contactId,
          account_type: 'bank_account',
          bank_account: {
            name: params.accountHolderName,
            ifsc: params.ifscCode,
            account_number: params.accountNumber,
          },
        },
        {
          auth: {
            username: auth.username,
            password: auth.password,
          },
          timeout: 20000,
        },
      ),
  );

  return { id: response.data.id };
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
