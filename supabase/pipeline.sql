-- RavidStudio Products board (shared across everyone who logs in to the app).
-- Run once in Supabase → SQL Editor. Safe to run again.
-- Photos go to the private Storage bucket "product-photos" (the app creates it automatically).

CREATE TABLE IF NOT EXISTS pipeline_products (
  id          TEXT PRIMARY KEY,
  stage       TEXT NOT NULL DEFAULT 'researched',
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pipeline_products_updated_idx ON pipeline_products (updated_at DESC);

-- Only the server (service-role key) may read/write; the public anon key gets nothing.
ALTER TABLE pipeline_products ENABLE ROW LEVEL SECURITY;
