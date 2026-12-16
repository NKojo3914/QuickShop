-- One-time code for linking the seller's Telegram chat (/register <code>)
ALTER TABLE stores ADD COLUMN IF NOT EXISTS telegram_register_code text;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS telegram_register_code_expires_at timestamptz;
