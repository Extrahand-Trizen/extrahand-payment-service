import assert from 'assert';
import { normalizeCancellationPolicy } from './cancellationPolicyConfig';

const hourly = {
  freeWindowMinutes: 120,
  lateCancellationFeeRupees: 49,
};

function testLegacyFeeGroupsMigrateToCategoryFees(): void {
  const policy = normalizeCancellationPolicy({
    revision: 3,
    bookNow: {
      freeWindowHours: 24,
      shortWindowHours: 4,
      feesByGroup: {
        home_cleaning: {
          within24Hours: 10,
          withinShortWindow: 20,
          partnerReached: 30,
        },
        ac_services: {
          within24Hours: 40,
          withinShortWindow: 50,
          partnerReached: 60,
        },
        appliance_repair: {
          within24Hours: 70,
          withinShortWindow: 80,
          partnerReached: 90,
        },
      },
    },
    hourly,
  });

  assert.deepStrictEqual(policy.bookNow.feesByCategory['full-house'], {
    within24Hours: 10,
    withinShortWindow: 20,
    partnerReached: 30,
  });
  assert.deepStrictEqual(policy.bookNow.feesByCategory['ac-services'], {
    within24Hours: 40,
    withinShortWindow: 50,
    partnerReached: 60,
  });
  assert.deepStrictEqual(policy.bookNow.feesByCategory['appliance-repair'], {
    within24Hours: 70,
    withinShortWindow: 80,
    partnerReached: 90,
  });
}

function testDynamicCategoryFeesArePreserved(): void {
  const policy = normalizeCancellationPolicy({
    revision: 4,
    bookNow: {
      freeWindowHours: 24,
      shortWindowHours: 4,
      feesByCategory: {
        default: {
          within24Hours: 99,
          withinShortWindow: 199,
          partnerReached: 299,
        },
        plumbing: {
          within24Hours: 25,
          withinShortWindow: 50,
          partnerReached: 75,
        },
      },
    },
    hourly,
  });

  assert.deepStrictEqual(policy.bookNow.feesByCategory.plumbing, {
    within24Hours: 25,
    withinShortWindow: 50,
    partnerReached: 75,
  });
}

testLegacyFeeGroupsMigrateToCategoryFees();
testDynamicCategoryFeesArePreserved();
console.log('cancellationPolicyConfig.test.ts: all tests passed');
