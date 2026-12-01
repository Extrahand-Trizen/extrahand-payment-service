import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assertPaymentKeyIdMatchesEnvironment } from './paymentEnvironment';

describe('assertPaymentKeyIdMatchesEnvironment', () => {
  it('accepts key IDs that match the selected environment', () => {
    assert.doesNotThrow(() => assertPaymentKeyIdMatchesEnvironment('test', 'rzp_test_key'));
    assert.doesNotThrow(() => assertPaymentKeyIdMatchesEnvironment('live', 'rzp_live_key'));
  });

  it('rejects a Live key ID for Test mode', () => {
    assert.throws(
      () => assertPaymentKeyIdMatchesEnvironment('test', 'rzp_live_key'),
      /Razorpay test key ID must start with "rzp_test_"/,
    );
  });

  it('rejects a Test key ID for Live mode', () => {
    assert.throws(
      () => assertPaymentKeyIdMatchesEnvironment('live', 'rzp_test_key'),
      /Razorpay live key ID must start with "rzp_live_"/,
    );
  });
});