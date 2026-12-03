/**
 * Book Now fixed cancellation fees (₹) by service family.
 * Post & Choose continues to use percentage-based fees in feeCalculationService.
 */

import { Prisma } from '@prisma/client';
import { getFeeStructure } from './feeConfigService';
import {
  getCancellationPolicy,
  type CancellationPolicyConfiguration,
} from './cancellationPolicyConfig';
import type { CancellationFeeResult } from './feeCalculationService';

export type BookNowCancellationTier =
  | 'free'
  | 'within_24h'
  | 'within_4h'
  | 'partner_reached';

const HOME_CLEANING_CATALOG_IDS = new Set([
  'full-house',
  'bathroom',
  'kitchen',
  'sofa',
  'mattress',
  'window-glass',
]);
const AC_SERVICES_CATALOG_IDS = new Set([
  'ac-services',
  'ac-repair',
  'ac-servicing',
  'gas-refill',
  'install',
  'uninstall',
]);
const APPLIANCE_REPAIR_CATALOG_IDS = new Set([
  'appliance-repair',
  'washing-machine',
  'refrigerator',
  'water-purifier',
  'geyser',
]);

function normalizeBookNowCategoryKey(catalogId?: string | null): string {
  return String(catalogId || '').trim().toLowerCase() || 'default';
}

function feesForCategory(
  catalogId: string,
  policy: CancellationPolicyConfiguration['bookNow'],
) {
  if (policy.feesByCategory[catalogId]) return policy.feesByCategory[catalogId];
  if (AC_SERVICES_CATALOG_IDS.has(catalogId) && policy.feesByCategory['ac-services']) {
    return policy.feesByCategory['ac-services'];
  }
  if (
    APPLIANCE_REPAIR_CATALOG_IDS.has(catalogId) &&
    policy.feesByCategory['appliance-repair']
  ) {
    return policy.feesByCategory['appliance-repair'];
  }
  return policy.feesByCategory.default;
}

export function resolveBookNowCancellationTier(params: {
  taskStartDate: Date;
  cancelledAt: Date;
  partnerReachedLocation?: boolean;
  policy?: CancellationPolicyConfiguration['bookNow'];
}): BookNowCancellationTier {
  if (params.partnerReachedLocation) return 'partner_reached';

  const hoursUntilStart =
    (params.taskStartDate.getTime() - params.cancelledAt.getTime()) / (1000 * 60 * 60);

  const freeWindowHours = params.policy?.freeWindowHours ?? 24;
  const shortWindowHours = params.policy?.shortWindowHours ?? 4;
  if (hoursUntilStart > freeWindowHours) return 'free';
  if (hoursUntilStart > shortWindowHours) return 'within_24h';
  return 'within_4h';
}

function flatFeeForTier(
  categoryKey: string,
  tier: BookNowCancellationTier,
  policy: CancellationPolicyConfiguration['bookNow'],
): { feeRupees: number; policyKey: string } {
  const fees = feesForCategory(categoryKey, policy);
  switch (tier) {
    case 'free':
      return { feeRupees: 0, policyKey: 'book_now_free' };
    case 'within_24h':
      return { feeRupees: fees.within24Hours, policyKey: 'book_now_within_24h' };
    case 'within_4h':
      return { feeRupees: fees.withinShortWindow, policyKey: 'book_now_within_4h' };
    case 'partner_reached':
      return { feeRupees: fees.partnerReached, policyKey: 'book_now_partner_reached' };
    default:
      return { feeRupees: 0, policyKey: 'book_now_free' };
  }
}

export async function calculateBookNowCancellationFee(params: {
  catalogId?: string | null;
  /** Captured / refundable amount in rupees for this line (includes GST when full order). */
  amount: number | Prisma.Decimal;
  taskStartDate: Date;
  cancelledAt: Date;
  partnerReachedLocation?: boolean;
  /**
   * Whether a Partner/Helper is actually assigned to the task.
   * When false, customer pays ₹0 fee and receives 100% of `amount` back.
   * When omitted, falls back to existing time-based tiers (legacy callers).
   */
  partnerAssigned?: boolean;
}): Promise<
  CancellationFeeResult & {
    policyKey: string;
    tier: BookNowCancellationTier;
    policyRevision: number;
    freeWindowHours: number;
    shortWindowHours: number;
  }
> {
  const policyRecord = await getCancellationPolicy();
  const feeStructure = await getFeeStructure();
  const originalAmount = new Prisma.Decimal(params.amount.toString());
  const categoryKey = normalizeBookNowCategoryKey(params.catalogId);

  // No partner assigned → full refund of amount paid (incl. GST portion in amount); no time fees.
  if (params.partnerAssigned === false) {
    const zero = new Prisma.Decimal('0.00');
    return {
      cancellationFee: zero,
      cancellationFeePercentage: 0,
      refundAmount: originalAmount.toDecimalPlaces(2),
      toOtherParty: zero,
      toPlatform: zero,
      policyKey: 'book_now_no_partner_assigned',
      tier: 'free',
      policyRevision: policyRecord.policy.revision,
      freeWindowHours: policyRecord.policy.bookNow.freeWindowHours,
      shortWindowHours: policyRecord.policy.bookNow.shortWindowHours,
      feeBreakdown: {
        originalAmount,
        cancellationFee: zero,
        refundAmount: originalAmount.toDecimalPlaces(2),
        toOtherParty: zero,
        toPlatform: zero,
      },
    };
  }

  const tier = resolveBookNowCancellationTier({
    taskStartDate: params.taskStartDate,
    cancelledAt: params.cancelledAt,
    partnerReachedLocation: params.partnerReachedLocation,
    policy: policyRecord.policy.bookNow,
  });
  const { feeRupees, policyKey } = flatFeeForTier(
    categoryKey,
    tier,
    policyRecord.policy.bookNow,
  );

  let cancellationFee = new Prisma.Decimal(feeRupees);
  if (cancellationFee.greaterThan(originalAmount)) {
    cancellationFee = originalAmount.toDecimalPlaces(2);
  }

  let refundAmount = originalAmount.sub(cancellationFee).toDecimalPlaces(2);
  if (refundAmount.lessThan(0)) {
    refundAmount = new Prisma.Decimal('0.00');
  }

  const cancellationFeePercentage = originalAmount.greaterThan(0)
    ? parseFloat(cancellationFee.div(originalAmount).toDecimalPlaces(4).toString())
    : 0;

  const toOtherParty = cancellationFee
    .mul(feeStructure.cancellationFees.distribution.toOtherParty)
    .toDecimalPlaces(2);
  const toPlatform = cancellationFee
    .mul(feeStructure.cancellationFees.distribution.toPlatform)
    .toDecimalPlaces(2);

  return {
    cancellationFee,
    cancellationFeePercentage,
    refundAmount,
    toOtherParty,
    toPlatform,
    policyKey,
    tier,
    policyRevision: policyRecord.policy.revision,
    freeWindowHours: policyRecord.policy.bookNow.freeWindowHours,
    shortWindowHours: policyRecord.policy.bookNow.shortWindowHours,
    feeBreakdown: {
      originalAmount,
      cancellationFee,
      refundAmount,
      toOtherParty,
      toPlatform,
    },
  };
}

export function describeBookNowCancellationPolicy(params: {
  catalogId?: string | null;
  tier: BookNowCancellationTier;
  cancellationFee: number | Prisma.Decimal;
  policyKey?: string;
  freeWindowHours?: number;
  shortWindowHours?: number;
}): { label: string; policyKey: string } {
  const categoryKey = normalizeBookNowCategoryKey(params.catalogId);
  const fee = Math.round(parseFloat(String(params.cancellationFee)) || 0);
  const tier = params.tier;

  if (params.policyKey === 'book_now_no_partner_assigned') {
    return {
      label: 'Free cancellation — no partner assigned',
      policyKey: 'book_now_no_partner_assigned',
    };
  }
  if (tier === 'free' || fee <= 0) {
    return {
      label: `Free cancellation — more than ${params.freeWindowHours ?? 24} hours before service`,
      policyKey: 'book_now_free',
    };
  }

  const groupLabel =
    categoryKey === 'default'
      ? 'Book Now'
      : AC_SERVICES_CATALOG_IDS.has(categoryKey)
        ? 'AC Services'
        : APPLIANCE_REPAIR_CATALOG_IDS.has(categoryKey)
          ? 'Appliance Repair'
          : HOME_CLEANING_CATALOG_IDS.has(categoryKey)
            ? 'Home Cleaning'
            : categoryKey
                .split(/[-_ ]+/)
                .filter(Boolean)
                .map((part) => part[0].toUpperCase() + part.slice(1))
                .join(' ') || 'Book Now';

  if (tier === 'partner_reached') {
    return {
      label: `₹${fee} cancellation fee (${groupLabel}) — partner reached location`,
      policyKey: 'book_now_partner_reached',
    };
  }
  if (tier === 'within_4h') {
    return {
      label: `₹${fee} cancellation fee (${groupLabel}) — within ${params.shortWindowHours ?? 4} hours of service`,
      policyKey: 'book_now_within_4h',
    };
  }
  return {
    label: `₹${fee} cancellation fee (${groupLabel}) — between ${params.shortWindowHours ?? 4} and ${params.freeWindowHours ?? 24} hours of service`,
    policyKey: 'book_now_within_24h',
  };
}
