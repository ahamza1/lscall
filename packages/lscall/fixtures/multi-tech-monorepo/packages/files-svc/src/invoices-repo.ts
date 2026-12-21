import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export async function invoicesFor(customerId: string) {
  const { rows } = await pool.query("SELECT id, total_cents, pdf_key FROM invoices WHERE customer_id = $1", [customerId]);
  return rows;
}

export async function insertInvoice(id: string, customerId: string, totalCents: number) {
  await pool.query("INSERT INTO invoices (id, customer_id, total_cents) VALUES ($1, $2, $3)", [id, customerId, totalCents]);
}
