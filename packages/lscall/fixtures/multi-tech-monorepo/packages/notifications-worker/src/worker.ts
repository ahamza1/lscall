import { Worker } from "bullmq";
import { Kafka } from "kafkajs";
import * as Sentry from "@sentry/node";

Sentry.init({ dsn: process.env.SENTRY_DSN });

const connection = { host: "redis", port: 6379 };

// Consumes the BullMQ queue produced by orders-api (`new Queue("emails")`).
export const emailWorker = new Worker(
  "emails",
  async (job) => {
    console.log("sending confirmation", job.data.orderId);
  },
  { connection },
);

const consumer = new Kafka({ clientId: "notifications-worker", brokers: ["kafka:9092"] }).consumer({ groupId: "notifications" });

export async function start() {
  await consumer.connect();
  await consumer.subscribe({ topic: "orders.created" });
  await consumer.run({
    eachMessage: async () => {
      // ORDERS_API_URL comes from docker-compose.yml (services.notifications-worker.environment).
      const res = await fetch(`${process.env.ORDERS_API_URL}/orders/summary`);
      console.log("orders summary", await res.json());
    },
  });
}
