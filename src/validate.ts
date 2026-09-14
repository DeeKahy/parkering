/** Ported from RustBot src/commands/park.rs to keep accepted input identical. */

export function isValidDanishPhone(phone: string): boolean {
  return /^\d{8}$/.test(phone);
}

export function isValidDanishPlate(plate: string): boolean {
  const t = plate.trim();
  return t.length >= 2 && t.length <= 10;
}

export function isValidTime(hour: number, minute: number): boolean {
  return Number.isInteger(hour) && Number.isInteger(minute)
    && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

/**
 * Students live on student.aau.dk; staff live on aau.dk. Only students get in,
 * which is the whole point of the rebuild, so the staff domain is NOT accepted.
 */
const STUDENT_DOMAIN = 'student.aau.dk';

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Any deliverable-looking address, for the APCOA receipt. Deliberately loose:
 * it is only ever handed to APCOA, and a typo costs the student a receipt, not
 * a permit.
 */
export function isValidEmail(raw: string): boolean {
  const email = normalizeEmail(raw);
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function isStudentEmail(raw: string): boolean {
  const email = normalizeEmail(raw);
  // Exactly one @, non-empty local part, and the student domain verbatim.
  // Guards against `x@student.aau.dk.evil.com` and `x@sub.student.aau.dk`.
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return false;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (domain !== STUDENT_DOMAIN) return false;
  // Conservative local-part check; AAU issues addresses well inside this set.
  return /^[a-z0-9._%+-]+$/.test(local);
}
