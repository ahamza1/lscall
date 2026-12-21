variable "reports_bucket" {
  type    = string
  default = "acme-reports-prod"
}

resource "aws_s3_bucket" "reports" {
  bucket = var.reports_bucket
}
