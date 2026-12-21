import assert from 'node:assert/strict';
import { TestContext, test } from 'node:test';
import axios, { AxiosResponse } from 'axios';
import logger from '../config/logger';
import {
  createRazorpayXContact,
  createRazorpayXFundAccount,
} from './razorpayxService';

function setTestEnvironment(t: TestContext): void {
  const values: Record<string, string> = {
    TASK_SERVICE_URL: 'http://localhost:4002',
    POSTGRESDB_URI: 'postgresql://test:test@localhost:5432/test',
    RAZORPAYX_KEY_ID: 'rzp_test_key',
    RAZORPAYX_KEY_SECRET: 'test-secret',
    RAZORPAYX_ACCOUNT_NUMBER: 'test-account',
  };
  const previous = new Map<string, string | undefined>();

  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }

  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('logs contact and fund-account requests with a shared correlation ID', async (t) => {
  setTestEnvironment(t);
  const events: Array<{ level: string; message: string; metadata?: Record<string, unknown> }> = [];
  const correlationId = 'bank-add-correlation-id';

  t.mock.method(logger, 'info', (...args: unknown[]) => {
    events.push({
      level: 'info',
      message: String(args[0]),
      metadata: args[1] as Record<string, unknown>,
    });
    return logger;
  });
  t.mock.method(logger, 'error', (...args: unknown[]) => {
    events.push({
      level: 'error',
      message: String(args[0]),
      metadata: args[1] as Record<string, unknown>,
    });
    return logger;
  });

  let call = 0;
  t.mock.method(axios, 'post', async () => {
    call += 1;
    return {
      data: { id: `razorpay-id-${call}` },
      status: 201,
      headers: { 'x-razorpay-request-id': `request-${call}` },
    } as AxiosResponse;
  });

  await createRazorpayXContact({
    name: 'Private Person',
    email: 'private@example.test',
    phone: '9876543210',
    referenceId: 'private-user-id',
    correlationId,
  });
  await createRazorpayXFundAccount({
    contactId: 'razorpay-id-1',
    accountHolderName: 'Private Person',
    ifscCode: 'TEST0001234',
    accountNumber: '123456789012',
    correlationId,
  });

  const requestEvents = events.filter((event) => event.metadata?.provider === 'razorpayx');
  assert.deepEqual(
    requestEvents.map((event) => event.metadata?.operation),
    ['create_contact', 'create_contact', 'create_fund_account', 'create_fund_account'],
  );
  assert.deepEqual(
    requestEvents.map((event) => event.metadata?.event),
    ['request_initiated', 'request_succeeded', 'request_initiated', 'request_succeeded'],
  );
  assert.ok(requestEvents.every((event) => event.metadata?.correlationId === correlationId));
  assert.equal(requestEvents[1].metadata?.requestId, 'request-1');
  assert.equal(requestEvents[3].metadata?.requestId, 'request-2');
  assert.ok(typeof requestEvents[1].metadata?.durationMs === 'number');
  assert.ok(typeof requestEvents[3].metadata?.durationMs === 'number');
  assert.doesNotMatch(JSON.stringify(requestEvents), /Private Person|private@example\.test|9876543210|123456789012|TEST0001234|private-user-id/);
});

test('logs sanitized Razorpay failure details and rethrows the original error', async (t) => {
  setTestEnvironment(t);
  const events: Array<{ level: string; message: string; metadata?: Record<string, unknown> }> = [];

  t.mock.method(logger, 'info', (...args: unknown[]) => {
    events.push({
      level: 'info',
      message: String(args[0]),
      metadata: args[1] as Record<string, unknown>,
    });
    return logger;
  });
  t.mock.method(logger, 'error', (...args: unknown[]) => {
    events.push({
      level: 'error',
      message: String(args[0]),
      metadata: args[1] as Record<string, unknown>,
    });
    return logger;
  });

  const failure = Object.assign(new Error('Razorpay rejected Private Person'), {
    isAxiosError: true,
    response: {
      status: 403,
      data: {
        error: {
          code: 'BAD_REQUEST_ERROR',
          description: 'Request for Private Person account 1234 5678 9012 was prohibited',
        },
      },
      headers: { 'x-razorpay-request-id': 'request-failed-1' },
    },
  });
  t.mock.method(axios, 'post', async () => {
    throw failure;
  });

  await assert.rejects(
    createRazorpayXFundAccount({
      contactId: 'razorpay-contact-id',
      accountHolderName: 'Private Person',
      ifscCode: 'TEST0001234',
      accountNumber: '123456789012',
      correlationId: 'bank-add-failure-id',
    }),
    (error: unknown) => error === failure,
  );

  const failureEvent = events.find((event) => event.message === 'RazorpayX request failed');
  assert.ok(failureEvent);
  assert.equal(failureEvent.metadata?.correlationId, 'bank-add-failure-id');
  assert.equal(failureEvent.metadata?.operation, 'create_fund_account');
  assert.equal(failureEvent.metadata?.httpStatus, 403);
  assert.equal(failureEvent.metadata?.razorpayErrorCode, 'BAD_REQUEST_ERROR');
  assert.equal(failureEvent.metadata?.requestId, 'request-failed-1');
  assert.match(String(failureEvent.metadata?.errorDescription), /\[REDACTED\]/);
  assert.doesNotMatch(
    JSON.stringify(failureEvent.metadata),
    /Private Person|1234\s*5678\s*9012|TEST0001234/,
  );
  assert.ok(typeof failureEvent.metadata?.durationMs === 'number');
});
