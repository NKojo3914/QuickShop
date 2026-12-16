import crypto from "node:crypto";

// ── Webhook secret ────────────────────────────────────────────────────────────
// Telegram echoes the `secret_token` given to setWebhook in the
// X-Telegram-Bot-Api-Secret-Token header of every update it delivers. We derive
// it per store from a server secret, so nothing extra has to be stored, and a
// new server secret takes effect at the next startup (index.ts re-registers
// every store's webhook before accepting traffic).

function webhookKey(): string {
  const key = process.env.TELEGRAM_WEBHOOK_SECRET?.trim() || process.env.JWT_SECRET?.trim();
  if (!key) throw new Error("TELEGRAM_WEBHOOK_SECRET or JWT_SECRET must be set");
  return key;
}

/** Telegram allows 1-256 chars of A-Z, a-z, 0-9, _ and -. A hex digest fits. */
export function telegramWebhookSecret(storeId: number): string {
  return crypto.createHmac("sha256", webhookKey()).update(`telegram-webhook:${storeId}`).digest("hex");
}

export function isValidTelegramWebhookSecret(storeId: number, header: string | undefined): boolean {
  if (!header) return false;
  const expected = Buffer.from(telegramWebhookSecret(storeId));
  const given = Buffer.from(header);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** Body for Telegram's setWebhook, always with the secret. */
export function setWebhookBody(storeId: number, webhookUrl: string): string {
  return JSON.stringify({
    url: webhookUrl,
    secret_token: telegramWebhookSecret(storeId),
    allowed_updates: ["message"],
  });
}

// ── Seller registration code ─────────────────────────────────────────────────
// `/register` used to link whoever sent it. Now the logged-in seller gets a
// one-time code from the dashboard and sends `/register <code>` to the bot.

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
export const REGISTER_CODE_TTL_MS = 15 * 60 * 1000;

export function generateRegisterCode(): string {
  const bytes = crypto.randomBytes(8);
  let code = "";
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length]; // 256 % 32 === 0, no bias
  return code;
}

export function registerCodesMatch(stored: string | null | undefined, given: string): boolean {
  if (!stored) return false;
  const a = Buffer.from(stored);
  const b = Buffer.from(given.trim().toUpperCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
