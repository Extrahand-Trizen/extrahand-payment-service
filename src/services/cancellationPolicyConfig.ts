import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';

export type CancellationPolicyFees = {
  within24Hours: number;
  withinShortWindow: number;
  partnerReached: number;
};

export type CancellationPolicyConfiguration = {
  revision: number;
  bookNow: {
    freeWindowHours: number;
    shortWindowHours: number;
    feesByCategory: Record<string, CancellationPolicyFees>;
  };
  hourly: {
    freeWindowMinutes: number;
    lateCancellationFeeRupees: number;
  };
};

export type CancellationPolicyRecord = {
  policy: CancellationPolicyConfiguration;
  updatedAt: string | null;
  updatedBy: string | null;
};

const CONFIG_KEY = 'cancellation_policy';
const DEFAULT_HOME_CLEANING_FEES: CancellationPolicyFees = {
  within24Hours: 99,
  withinShortWindow: 199,
  partnerReached: 299,
};
const DEFAULT_AC_SERVICES_FEES: CancellationPolicyFees = {
  within24Hours: 99,
  withinShortWindow: 149,
  partnerReached: 249,
};
const DEFAULT_APPLIANCE_REPAIR_FEES: CancellationPolicyFees = {
  within24Hours: 49,
  withinShortWindow: 99,
  partnerReached: 149,
};
const HOME_CLEANING_CATEGORY_KEYS = [
  'full-house',
  'bathroom',
  'kitchen',
  'sofa',
  'mattress',
  'window-glass',
];
const LEGACY_FEE_GROUPS = ['home_cleaning', 'ac_services', 'appliance_repair'] as const;

export const DEFAULT_CANCELLATION_POLICY: CancellationPolicyConfiguration = {
  revision: 1,
  bookNow: {
    freeWindowHours: 24,
    shortWindowHours: 4,
    feesByCategory: {
      default: DEFAULT_HOME_CLEANING_FEES,
      'home-cleaning': DEFAULT_HOME_CLEANING_FEES,
      ...Object.fromEntries(
        HOME_CLEANING_CATEGORY_KEYS.map((key) => [key, DEFAULT_HOME_CLEANING_FEES]),
      ),
      'ac-services': DEFAULT_AC_SERVICES_FEES,
      'appliance-repair': DEFAULT_APPLIANCE_REPAIR_FEES,
    },
  },
  hourly: {
    freeWindowMinutes: 120,
    lateCancellationFeeRupees: 49,
  },
};

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function normalizeCancellationPolicy(value: unknown): CancellationPolicyConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Cancellation policy must be an object');
  }
  const policy = value as Record<string, unknown>;
  const bookNow = policy.bookNow as Record<string, unknown> | undefined;
  const hourly = policy.hourly as Record<string, unknown> | undefined;
  const feeEntries =
    (bookNow?.feesByCategory ?? bookNow?.feesByGroup) as
      | Record<string, unknown>
      | undefined;

  if (
    !Number.isInteger(policy.revision) ||
    !isNonNegativeFiniteNumber(bookNow?.freeWindowHours) ||
    !isNonNegativeFiniteNumber(bookNow?.shortWindowHours) ||
    Number(bookNow?.shortWindowHours) > Number(bookNow?.freeWindowHours) ||
    !isNonNegativeFiniteNumber(hourly?.freeWindowMinutes) ||
    !isNonNegativeFiniteNumber(hourly?.lateCancellationFeeRupees)
  ) {
    throw new Error('Cancellation policy contains invalid thresholds or fees');
  }

  const feesByCategory: Record<string, CancellationPolicyFees> = {
    ...DEFAULT_CANCELLATION_POLICY.bookNow.feesByCategory,
  };
  const legacyGroups = bookNow?.feesByGroup as Record<string, unknown> | undefined;
  if (legacyGroups) {
    for (const group of LEGACY_FEE_GROUPS) {
      const fees = legacyGroups[group] as Record<string, unknown> | undefined;
      if (
        !isNonNegativeFiniteNumber(fees?.within24Hours) ||
        !isNonNegativeFiniteNumber(fees?.withinShortWindow) ||
        !isNonNegativeFiniteNumber(fees?.partnerReached)
      ) {
        throw new Error(`Cancellation policy fees are invalid for ${group}`);
      }
      const normalizedFees = {
        within24Hours: fees.within24Hours,
        withinShortWindow: fees.withinShortWindow,
        partnerReached: fees.partnerReached,
      };
      const categoryKeys =
        group === 'home_cleaning'
          ? ['home-cleaning', ...HOME_CLEANING_CATEGORY_KEYS]
          : [group === 'ac_services' ? 'ac-services' : 'appliance-repair'];
      for (const categoryKey of categoryKeys) {
        feesByCategory[categoryKey] = normalizedFees;
      }
    }
  }

  if (!feeEntries || typeof feeEntries !== 'object' || Array.isArray(feeEntries)) {
    throw new Error('Cancellation policy category fees are missing');
  }
  const hasDynamicCategoryFees = Boolean(bookNow?.feesByCategory);
  if (hasDynamicCategoryFees) {
    for (const [categoryKey, rawFees] of Object.entries(feeEntries)) {
      const fees = rawFees as Record<string, unknown> | undefined;
      if (
        !categoryKey.trim() ||
        !isNonNegativeFiniteNumber(fees?.within24Hours) ||
        !isNonNegativeFiniteNumber(fees?.withinShortWindow) ||
        !isNonNegativeFiniteNumber(fees?.partnerReached)
      ) {
        throw new Error(`Cancellation policy fees are invalid for ${categoryKey}`);
      }
      feesByCategory[categoryKey] = {
        within24Hours: fees.within24Hours,
        withinShortWindow: fees.withinShortWindow,
        partnerReached: fees.partnerReached,
      };
    }
  }

  for (const categoryKey of Object.keys(DEFAULT_CANCELLATION_POLICY.bookNow.feesByCategory)) {
    if (!feesByCategory[categoryKey]) {
      throw new Error(`Cancellation policy fees are invalid for ${categoryKey}`);
    }
  }

  return {
    revision: Number(policy.revision),
    bookNow: {
      freeWindowHours: bookNow.freeWindowHours as number,
      shortWindowHours: bookNow.shortWindowHours as number,
      feesByCategory,
    },
    hourly: {
      freeWindowMinutes: hourly.freeWindowMinutes as number,
      lateCancellationFeeRupees: hourly.lateCancellationFeeRupees as number,
    },
  };
}

export async function getCancellationPolicy(): Promise<CancellationPolicyRecord> {
  const config = await prisma.systemConfig.findUnique({
    where: { configKey: CONFIG_KEY },
  });
  if (!config) {
    return { policy: DEFAULT_CANCELLATION_POLICY, updatedAt: null, updatedBy: null };
  }
  return {
    policy: normalizeCancellationPolicy(config.configValue),
    updatedAt: config.updatedAt.toISOString(),
    updatedBy: config.updatedBy,
  };
}

export async function updateCancellationPolicy(
  input: Omit<CancellationPolicyConfiguration, 'revision'>,
  updatedBy?: string,
): Promise<CancellationPolicyRecord> {
  const current = await getCancellationPolicy();
  const nextPolicy = normalizeCancellationPolicy({
    ...input,
    revision: current.policy.revision + 1,
  });
  const config = await prisma.systemConfig.upsert({
    where: { configKey: CONFIG_KEY },
    update: {
      configValue: nextPolicy as Prisma.InputJsonValue,
      description: 'Published cancellation policy for Book Now and Hourly Helper',
      category: 'cancellation_policies',
      updatedBy,
    },
    create: {
      configKey: CONFIG_KEY,
      configValue: nextPolicy as Prisma.InputJsonValue,
      description: 'Published cancellation policy for Book Now and Hourly Helper',
      category: 'cancellation_policies',
      updatedBy,
    },
  });
  return {
    policy: nextPolicy,
    updatedAt: config.updatedAt.toISOString(),
    updatedBy: config.updatedBy,
  };
}
