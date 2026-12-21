async function handle(req: Request) {
  return new Response(new URL(req.url).searchParams.get("q") ?? "");
}
export { handle as GET, handle as HEAD };
