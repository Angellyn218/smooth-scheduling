ALTER TABLE "user_settings" ALTER COLUMN "buffer_minutes" SET DEFAULT 15;--> statement-breakpoint
-- Buffers are not user-adjustable in the MVP (FV-01), so every 10 came from the old default.
UPDATE "user_settings" SET "buffer_minutes" = 15 WHERE "buffer_minutes" = 10;
