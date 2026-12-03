type ErrorRecord = Record<string, unknown>;

function isRecord(value: unknown): value is ErrorRecord {
  return typeof value === 'object' && value !== null;
}

export function getPaymentErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.trim()) return error.trim();

  const candidate = isRecord(error) ? error : {};
  const response = isRecord(candidate.response) ? candidate.response : {};
  const responseData = isRecord(response.data) ? response.data : {};
  const nestedError = isRecord(candidate.error) ? candidate.error : {};
  const responseError = isRecord(responseData.error) ? responseData.error : {};
  const nestedMessage = isRecord(candidate.message) ? candidate.message : {};
  const candidates = [
    responseError,
    responseData,
    nestedError,
    nestedMessage,
    candidate,
  ];

  for (const details of candidates) {
    for (const key of ['description', 'reason', 'message', 'code']) {
      const value = details[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }

  return fallback;
}
