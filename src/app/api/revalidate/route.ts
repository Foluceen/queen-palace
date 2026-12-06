import { revalidatePath, revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { revalidateAuthorized, signatureAuthorized } from "@/lib/revalidate-auth";

export const dynamic = "force-dynamic";

/**
 * Called by the store's API server after admin changes, new orders and Paystack payments, so the
 * storefront updates at once instead of waiting for its timed refresh. Requests must be signed
 * with the API server's private key; anything else gets 401 and nothing is refreshed, so this
 * can't be used to run up cache writes.
 */
export async function POST(req: Request) {
  const h = req.headers;
  const ok = signatureAuthorized(h.get("x-revalidate-timestamp"), h.get("x-revalidate-signature")) || revalidateAuthorized(h.get("authorization"), process.env.REVALIDATE_SECRET);
  if (!ok) return NextResponse.json({ error: { code: "unauthorized", message: "Not allowed." } }, { status: 401 });
  revalidateTag("catalog");
  revalidatePath("/", "layout");
  return NextResponse.json({ revalidated: true, at: new Date().toISOString() });
}
