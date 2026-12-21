import type { NextApiRequest, NextApiResponse } from "next";

export default function legacy(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "PUT" && req.method !== "DELETE") return res.status(405).end();
  res.status(204).end();
}
