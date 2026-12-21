export default async function session(req: { method?: string }, res: { end(): void }) {
  switch (req.method) {
    case "GET":
    case "POST":
      return res.end();
  }
}
