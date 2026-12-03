import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getPaymentErrorMessage } from './paymentError';

describe('getPaymentErrorMessage', () => {
  it('uses the provider description from a structured Razorpay error', () => {
    assert.equal(
      getPaymentErrorMessage(
        { error: { code: 'BAD_REQUEST_ERROR', description: 'Invalid order amount' } },
        'Order creation failed',
      ),
      'Invalid order amount',
    );
  });

  it('extracts details when the error message itself is an object', () => {
    assert.equal(
      getPaymentErrorMessage(
        { message: { description: 'Currency is not supported' } },
        'Order creation failed',
      ),
      'Currency is not supported',
    );
  });

  it('uses a string error message and falls back for unrecognized values', () => {
    assert.equal(getPaymentErrorMessage(new Error('Provider unavailable'), 'Order creation failed'), 'Provider unavailable');
    assert.equal(getPaymentErrorMessage({ message: {} }, 'Order creation failed'), 'Order creation failed');
  });
});
