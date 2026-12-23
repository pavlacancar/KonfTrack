ALTER TABLE "conferences"
  ADD COLUMN "description" TEXT,
  ADD COLUMN "timezone" VARCHAR(64) NOT NULL DEFAULT 'Europe/Zagreb';