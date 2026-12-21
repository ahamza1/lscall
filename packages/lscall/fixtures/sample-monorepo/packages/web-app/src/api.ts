const API_BASE = "http://localhost:8080";

export async function checkout(cart: unknown) {
  return fetch(`${API_BASE}/checkout`, { method: "POST", body: JSON.stringify(cart) });
}

export async function loadOrder(id: string) {
  return fetch(`${API_BASE}/orders/${id}`);
}
