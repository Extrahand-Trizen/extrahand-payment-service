type CustomerRefundStatusSource = {
  providerStatus?: string | null;
  providerProcessedAt?: Date | null;
  settlementStatus?: string | null;
  settledAt?: Date | null;
  updatedAt: Date;
};

export type CustomerRefundStatusMetadata = {
  statusUpdatedAt: Date | null;
  refundProcessedWebhook: boolean;
  refundSettledInBank: boolean;
};

export function resolveCustomerRefundStatusMetadata(
  refund: CustomerRefundStatusSource,
): CustomerRefundStatusMetadata {
  const providerStatus = String(refund.providerStatus || '').trim().toLowerCase();
  const refundSettledInBank =
    String(refund.settlementStatus || '').trim().toLowerCase() === 'settled' ||
    Boolean(refund.settledAt);
  const refundProcessedWebhook =
    Boolean(refund.providerProcessedAt) ||
    ['processed', 'completed', 'success'].includes(providerStatus);

  return {
    statusUpdatedAt:
      (refundSettledInBank && refund.settledAt) ||
      refund.providerProcessedAt ||
      (providerStatus ? refund.updatedAt : null),
    refundProcessedWebhook,
    refundSettledInBank,
  };
}

type CustomerRefundListEntry = {
  createdAt: Date;
  statusUpdatedAt: Date | null;
};

export function sortCustomerRefundsByStatusUpdate<
  T extends CustomerRefundListEntry,
>(refunds: readonly T[]): T[] {
  return [...refunds].sort((left, right) => {
    const leftStatusTime =
      left.statusUpdatedAt?.getTime() ?? left.createdAt.getTime();
    const rightStatusTime =
      right.statusUpdatedAt?.getTime() ?? right.createdAt.getTime();

    return (
      rightStatusTime - leftStatusTime ||
      right.createdAt.getTime() - left.createdAt.getTime()
    );
  });
}
