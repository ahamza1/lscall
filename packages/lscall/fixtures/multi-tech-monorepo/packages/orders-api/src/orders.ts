import { PrismaClient } from "@prisma/client";
import Stripe from "stripe";
import { Queue } from "bullmq";
import { Kafka } from "kafkajs";

const prisma = new PrismaClient();
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: "2024-06-20" });
const emailQueue = new Queue("emails", { connection: { host: "redis", port: 6379 } });
const producer = new Kafka({ clientId: "orders-api", brokers: ["kafka:9092"] }).producer();

export interface NewOrder {
  customerId: string;
  items: { sku: string; quantity: number }[];
  totalCents: number;
}

export async function listOrders() {
  return prisma.order.findMany({ take: 50 });
}

export async function orderSummary() {
  return prisma.order.count();
}

export async function createOrder(input: NewOrder) {
  const customer = await prisma.customer.findUnique({ where: { id: input.customerId } });
  if (!customer) throw new Error("unknown customer");

  await stripe.paymentIntents.create({ amount: input.totalCents, currency: "usd" });

  const order = await prisma.order.create({ data: { customerId: customer.id, totalCents: input.totalCents } });
  await prisma.orderItem.createMany({ data: input.items.map((i) => ({ ...i, orderId: order.id })) });

  await emailQueue.add("order-confirmation", { orderId: order.id, email: customer.email });
  await producer.send({ topic: "orders.created", messages: [{ key: order.id, value: JSON.stringify(order) }] });
  return order;
}
