-- Count wrong delivery-code attempts so the 6-digit code can't be brute-forced
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_code_attempts integer NOT NULL DEFAULT 0;
