import express from "express";
import * as Sentry from "@sentry/node";
import { createOrder, listOrders, orderSummary } from "./orders";

Sentry.init({ dsn: process.env.SENTRY_DSN });

const app = express();
app.use(express.json());

app.get("/orders", async (_req, res) => {
  res.json(await listOrders());
});

app.get("/orders/summary", async (_req, res) => {
  res.json(await orderSummary());
});

app.post("/orders", async (req, res) => {
  res.status(201).json(await createOrder(req.body));
});

app.listen(3000);
