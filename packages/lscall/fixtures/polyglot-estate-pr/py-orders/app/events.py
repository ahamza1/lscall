import json
import os

from confluent_kafka import Producer

ORDERS_CREATED = "orders.created"

producer = Producer({"bootstrap.servers": os.getenv("KAFKA_BOOTSTRAP", "localhost:9092")})


def publish_order_created(order_id: int, total: float) -> None:
    payload = json.dumps({"order_id": order_id, "total": total}).encode()
    producer.produce("orders.created", key=str(order_id), value=payload)
    producer.flush()
