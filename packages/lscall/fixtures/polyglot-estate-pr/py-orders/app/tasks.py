import boto3
from celery import Celery

celery_app = Celery("py-orders", broker="redis://redis:6379/0")
s3 = boto3.client("s3")


@celery_app.task(acks_late=True)
def send_receipt(order_id: int, body: str) -> None:
    s3.put_object(Bucket="order-receipts", Key=f"receipts/{order_id}.txt", Body=body.encode())
