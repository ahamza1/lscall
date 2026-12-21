import os

import httpx


async def charge(order_id: int, total: float) -> dict:
    async with httpx.AsyncClient(base_url=os.environ["BILLING_URL"], timeout=5.0) as client:
        resp = await client.post("/billing/charges", json={"order_id": order_id, "amount": total})
        resp.raise_for_status()
        return resp.json()
