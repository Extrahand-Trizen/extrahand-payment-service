import assert from 'node:assert/strict';
import { TestContext, test } from 'node:test';
import axios from 'axios';

test('saves bank details locally without creating a Razorpay contact or fund account', async (t) => {
  const previousEncryptionKey = process.env.BANK_ACCOUNT_ENCRYPTION_KEY;
  process.env.BANK_ACCOUNT_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  t.after(() => {
    if (previousEncryptionKey === undefined) delete process.env.BANK_ACCOUNT_ENCRYPTION_KEY;
    else process.env.BANK_ACCOUNT_ENCRYPTION_KEY = previousEncryptionKey;
  });

  let persistedData: Record<string, unknown> | undefined;
  let razorpayRequestCount = 0;
  t.mock.method(axios, 'post', async () => {
    razorpayRequestCount += 1;
    throw new Error('Bank-account saving must not call Razorpay');
  });

  const prisma = {
    bankAccount: {
      create: async (args: { data: Record<string, unknown> }) => {
        persistedData = args.data;
        return { ...args.data, id: 'bank-account-id' };
      },
    },
    userPaymentProfile: {
      findUnique: async () => null,
      upsert: async () => ({}),
    },
  };
  const prismaModulePath = require.resolve('../config/prisma');
  const originalPrismaModule = require.cache[prismaModulePath];
  require.cache[prismaModulePath] = {
    id: prismaModulePath,
    filename: prismaModulePath,
    loaded: true,
    exports: { prisma },
    children: [],
    paths: [],
    parent: null,
    path: require('path').dirname(prismaModulePath),
  } as NodeModule;
  t.after(() => {
    if (originalPrismaModule) require.cache[prismaModulePath] = originalPrismaModule;
    else delete require.cache[prismaModulePath];
  });

  const { upsertTaskerBankAccount } = await import('./bankAccountService');

  const result = await upsertTaskerBankAccount({
    userId: 'test-user-id',
    accountNumber: '123456789012',
    ifscCode: 'TEST0001234',
    accountHolderName: 'Test Account Holder',
    setAsDefault: true,
  });

  assert.equal(razorpayRequestCount, 0);
  assert.equal(result.success, true);
  assert.equal(result.isVerified, false);
  assert.equal(result.fundAccountId, undefined);
  assert.equal(persistedData?.isVerified, false);
  assert.equal(persistedData?.verifiedAt, null);
  assert.equal(persistedData?.verificationRef, null);
});
