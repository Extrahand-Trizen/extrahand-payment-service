import { randomUUID } from 'crypto';
import { prisma } from '../config/prisma';
import logger from '../config/logger';
import { buildEncryptedBankAccountPersistFields } from './bankAccountSecrets';
import { maskAccountNumberForDisplay } from '../utils/bankFieldCrypto';
import { redactSensitiveLogValues } from '../utils/logRedaction';

export async function upsertTaskerBankAccount(params: {
  userId: string;
  accountNumber: string;
  ifscCode: string;
  accountHolderName: string;
  bankName?: string;
  email?: string;
  phone?: string;
  setAsDefault?: boolean;
}): Promise<{
  success: boolean;
  bankAccountId?: string;
  maskedAccountNumber?: string;
  isVerified?: boolean;
  error?: string;
}> {
  const correlationId = randomUUID();
  const startedAt = Date.now();
  const sensitiveValues = [
    params.userId,
    params.accountNumber,
    params.ifscCode,
    params.ifscCode.toUpperCase(),
    params.accountHolderName,
    params.email,
    params.phone,
  ];

  logger.info('Bank account addition started', {
    operation: 'bank_account_addition',
    event: 'started',
    correlationId,
  });

  try {
    const accountNumber = params.accountNumber.trim();
    const ifscCode = params.ifscCode.trim().toUpperCase();
    const accountHolderName = params.accountHolderName.trim();

    if (!accountNumber || !ifscCode || !accountHolderName) {
      return { success: false, error: 'accountNumber, ifscCode and accountHolderName are required' };
    }

    const encryptedFields = buildEncryptedBankAccountPersistFields({
      accountNumber,
      accountHolderName,
    });

    const created = await prisma.bankAccount.create({
      data: {
        userId: params.userId,
        ...encryptedFields,
        ifscCode,
        bankName: params.bankName?.trim() || 'Unknown Bank',
        isVerified: false,
        verifiedAt: null,
        verificationRef: null,
      },
    });

    const profile = await prisma.userPaymentProfile.findUnique({
      where: { userId: params.userId },
    });

    if (params.setAsDefault || !profile?.defaultBankAccountId) {
      await prisma.userPaymentProfile.upsert({
        where: { userId: params.userId },
        update: {
          defaultBankAccountId: created.id,
          updatedAt: new Date(),
        },
        create: {
          userId: params.userId,
          defaultBankAccountId: created.id,
        },
      });
    }

    logger.info('Bank account addition completed', {
      operation: 'bank_account_addition',
      event: 'completed',
      correlationId,
      durationMs: Date.now() - startedAt,
    });

    return {
      success: true,
      bankAccountId: created.id,
      maskedAccountNumber:
        encryptedFields.accountNumber || maskAccountNumberForDisplay(accountNumber),
      isVerified: false,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to save bank account';

    logger.error('Error upserting bank account for payout', {
      operation: 'bank_account_addition',
      event: 'failed',
      correlationId,
      errorDescription: redactSensitiveLogValues(message, sensitiveValues),
      durationMs: Date.now() - startedAt,
    });
    return {
      success: false,
      error: message,
    };
  }
}
