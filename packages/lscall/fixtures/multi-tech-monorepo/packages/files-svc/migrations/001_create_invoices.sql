CREATE TABLE invoices (
  id           UUID PRIMARY KEY,
  customer_id  TEXT NOT NULL,
  total_cents  INTEGER NOT NULL,
  pdf_key      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX invoices_customer_id_idx ON invoices (customer_id);
