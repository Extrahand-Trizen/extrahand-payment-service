export function redactSensitiveLogValues(
  text: string,
  sensitiveValues: Array<string | undefined>,
): string {
  return sensitiveValues.reduce<string>((sanitized, value) => {
    const sensitiveValue = value?.trim();
    if (!sensitiveValue) return sanitized;
    const escapedValue = sensitiveValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exactMatchRedacted = sanitized.replace(
      new RegExp(escapedValue, 'gi'),
      '[REDACTED]',
    );
    const digits = sensitiveValue.replace(/\D/g, '');
    if (digits.length < 6) return exactMatchRedacted;
    return exactMatchRedacted.replace(
      new RegExp(digits.split('').join('\\D*'), 'g'),
      '[REDACTED]',
    );
  }, text);
}
