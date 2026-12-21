import express from "express";
import { Kafka } from "kafkajs";

const app = express();
const producer = new Kafka({ brokers: [] }).producer();

app.post("/checkout", async (req, res) => {
  await producer.send({ topic: process.env.ORDERS_TOPIC!, messages: [{ value: JSON.stringify(req.body) }] });
  res.sendStatus(202);
});

// Deliberately dynamic: the target URL is only known at runtime.
export async function notify(target: string) {
  await fetch(target);
}
