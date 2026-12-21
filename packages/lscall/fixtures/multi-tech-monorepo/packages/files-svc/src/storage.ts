import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

const s3 = new S3Client({ region: "us-east-1" });

// Bucket from a literal -> cloud:s3:acme-invoices (exact)
export async function storeInvoicePdf(key: string, body: Uint8Array) {
  await s3.send(new PutObjectCommand({ Bucket: "acme-invoices", Key: key, Body: body }));
}

// Bucket from process.env, defined only in packages/files-svc/.env.example -> inferred
export async function readUpload(key: string) {
  return s3.send(new GetObjectCommand({ Bucket: process.env.UPLOADS_BUCKET, Key: key }));
}

// Bucket from process.env, defined only by terraform `variable "reports_bucket"` default -> exact (IaC)
export async function publishReport(key: string, body: string) {
  await s3.send(new PutObjectCommand({ Bucket: process.env.REPORTS_BUCKET, Key: key, Body: body }));
}
