import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  resolveCustomerRefundStatusMetadata,
  sortCustomerRefundsByStatusUpdate,
} from './customerRefundStatus';

describe('resolveCustomerRefundStatusMetadata', () => {
  it('uses the settlement date and marks settled refunds as credited', () => {
    const metadata = resolveCustomerRefundStatusMetadata({
      providerStatus: 'processed',
      providerProcessedAt: new Date('2026-12-19T10:00:00.000Z'),
      settlementStatus: 'settled',
      settledAt: new Date('2026-12-20T10:00:00.000Z'),
      updatedAt: new Date('2026-12-21T10:00:00.000Z'),
    });

    assert.deepEqual(metadata, {
      statusUpdatedAt: new Date('2026-12-20T10:00:00.000Z'),
      refundProcessedWebhook: true,
      refundSettledInBank: true,
    });
  });

  it('uses the provider update date while a refund is still processing', () => {
    const metadata = resolveCustomerRefundStatusMetadata({
      providerStatus: 'pending',
      updatedAt: new Date('2026-12-21T10:00:00.000Z'),
    });

    assert.deepEqual(metadata, {
      statusUpdatedAt: new Date('2026-12-21T10:00:00.000Z'),
      refundProcessedWebhook: false,
      refundSettledInBank: false,
    });
  });
});

describe('sortCustomerRefundsByStatusUpdate', () => {
  it('orders by latest status update, then falls back to creation date', () => {
    const refunds = sortCustomerRefundsByStatusUpdate([
      {
        id: 'newer-created',
        createdAt: new Date('2026-12-21T10:00:00.000Z'),
        statusUpdatedAt: null,
      },
      {
        id: 'newer-status-update',
        createdAt: new Date('2026-12-17T10:00:00.000Z'),
        statusUpdatedAt: new Date('2026-12-22T10:00:00.000Z'),
      },
      {
        id: 'older-created',
        createdAt: new Date('2026-12-18T10:00:00.000Z'),
        statusUpdatedAt: null,
      },
    ]);

    assert.deepEqual(refunds.map((refund) => refund.id), [
      'newer-status-update',
      'newer-created',
      'older-created',
    ]);
  });
});
