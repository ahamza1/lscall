import os

import stripe
from fastapi import APIRouter, FastAPI, HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from .billing import charge
from .events import publish_order_created
from .models import Order
from .tasks import send_receipt

stripe.api_key = os.getenv("STRIPE_API_KEY")
engine = create_engine(os.getenv("DATABASE_URL", "sqlite:///orders.db"))

app = FastAPI(title="py-orders")
router = APIRouter(prefix="/orders", tags=["orders"])


@router.post("", status_code=201)
async def create_order(customer_id: str, total: float) -> dict:
    with Session(engine) as session:
        order = Order(customer_id=customer_id, total=total)
        session.add(order)
        session.commit()
        order_id = order.id
    stripe.PaymentIntent.create(amount=int(total * 100), currency="usd", metadata={"order_id": order_id})
    await charge(order_id, total)
    publish_order_created(order_id, total)
    send_receipt.delay(order_id, f"Order {order_id}: {total}")
    return {"id": order_id}


@router.get("/{id}")
def get_order(id: int) -> dict:
    with Session(engine) as session:
        order = session.scalars(select(Order).where(Order.id == id)).first()
        if order is None:
            raise HTTPException(status_code=404)
        return {"id": order.id, "total": float(order.total), "status": order.status}


app.include_router(router)
