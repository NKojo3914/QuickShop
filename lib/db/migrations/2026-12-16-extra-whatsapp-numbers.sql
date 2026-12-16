-- Additional labelled WhatsApp numbers per store: [{"label": "...", "number": "+233..."}]
ALTER TABLE stores ADD COLUMN IF NOT EXISTS extra_whatsapp_numbers jsonb NOT NULL DEFAULT '[]'::jsonb;
