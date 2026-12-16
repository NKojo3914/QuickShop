/**
 * Small in-memory fixed-window counter for failed attempts (login, password
 * re-checks). Fine for a single API instance; move to Redis/Postgres if the
 * API ever runs on several instances.
 */
interface Bucket { count: number; resetAt: number }

export class FailureLimiter {
  private buckets = new Map<string, Bucket>();

  constructor(private readonly max: number, private readonly windowMs: number) {}

  private bucket(key: string, now = Date.now()): Bucket | undefined {
    const b = this.buckets.get(key);
    if (b && b.resetAt <= now) {
      this.buckets.delete(key);
      return undefined;
    }
    return b;
  }

  /** Seconds until the key may try again, or 0 if it isn't blocked. */
  retryAfter(key: string): number {
    const b = this.bucket(key);
    return b && b.count >= this.max ? Math.ceil((b.resetAt - Date.now()) / 1000) : 0;
  }

  fail(key: string): void {
    const now = Date.now();
    const b = this.bucket(key, now);
    if (b) b.count += 1;
    else this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
    if (this.buckets.size > 50_000) this.sweep(now);
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  private sweep(now: number): void {
    for (const [k, b] of this.buckets) if (b.resetAt <= now) this.buckets.delete(k);
  }
}

const COMMON_PASSWORDS = new Set([
  "password", "password1", "password123", "12345678", "123456789", "1234567890",
  "qwertyuiop", "qwerty123", "11111111", "00000000", "iloveyou", "abcd1234",
  "abc12345", "letmein1", "welcome1", "admin123", "sunshine", "football",
  "princess", "baseball", "passw0rd", "p@ssw0rd", "quickshop", "quickshop1",
]);

/** Server-side password policy. Returns an error message, or null if OK. */
export function passwordProblem(password: string): string | null {
  if (password.length < 8) return "Password must be at least 8 characters";
  if (Buffer.byteLength(password) > 72) return "Password must be at most 72 bytes";
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return "That password is too common. Please choose another.";
  if (/^(.)\1+$/.test(password)) return "Password can't be one repeated character";
  return null;
}
