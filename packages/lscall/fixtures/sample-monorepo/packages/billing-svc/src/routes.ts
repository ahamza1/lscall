import Fastify from "fastify";

const fastify = Fastify();
fastify.get("/invoices/:id", async () => ({ ok: true }));
fastify.route({ method: "POST", url: "/invoices", handler: async () => ({ ok: true }) });
