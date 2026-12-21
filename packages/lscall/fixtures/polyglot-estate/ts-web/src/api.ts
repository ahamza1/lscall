export interface Order {
  id: string;
  total: number;
}

export async function createOrder(total: number): Promise<Order> {
  const res = await fetch("/orders", { method: "POST", body: JSON.stringify({ total }) });
  return res.json();
}

export async function getOrder(id: string): Promise<Order> {
  const res = await fetch(`/orders/${id}`);
  return res.json();
}
