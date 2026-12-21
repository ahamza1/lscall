import { Kafka } from "kafkajs";

const consumer = new Kafka({ brokers: [] }).consumer({ groupId: "billing" });

export async function start() {
  await consumer.subscribe({ topic: "orders.created" });
}
