/**
 * Phone helpers. Numbers are stored in E.164; logs only ever see masked numbers
 * (PII minimisation, spec §8).
 */
export function normalizePhone(input: string): string | null {
  const trimmed = input.trim();
  const digits = trimmed.replace(/[^\d]/g, '');
  if (trimmed.startsWith('+')) {
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  }
  // Bare 10-digit numbers are treated as North American.
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return '';
  if (phone.length <= 4) return '****';
  return `${phone.slice(0, Math.min(3, phone.length - 4))}${'*'.repeat(Math.max(phone.length - 7, 2))}${phone.slice(-4)}`;
}
