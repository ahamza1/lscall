import { NextResponse } from "next/server";

export async function GET(_req: Request, { params }: { params: { cartId: string } }) {
  return NextResponse.json({ cart: params.cartId, items: [] });
}

export const POST = async (req: Request) => {
  await fetch("http://inventory/reserve", { method: "POST", body: await req.text() });
  return NextResponse.json({ ok: true }, { status: 201 });
};
