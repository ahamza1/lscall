// Forwards Stripe events to an internal relay. STRIPE_WEBHOOK_URL is deliberately NOT defined in any
// .env / docker-compose / k8s / terraform file: the scan must keep it as an unresolved dynamic target.
export async function forwardStripeEvent(event: unknown) {
  await fetch(process.env.STRIPE_WEBHOOK_URL!, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(event),
  });
}
