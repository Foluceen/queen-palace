import { revalidatePath, revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { revalidateAuthorized } from "@/lib/revalidate-auth";

export const dynamic = "force-dynamic";

/**
 * Called by the backend after an admin change (products, collections, prices, settings, store
 * closed, navigation, pages) so the storefront updates at once instead of waiting for its
 * 10-minute refresh. Only the backend holds the secret; anyone else gets 401 and nothing is
 * refreshed, so this can't be used to run up cache writes.
 */
export async function POST(req: Request) {
  if (!process.env.REVALIDATE_SECRET) return NextResponse.json({ error: { code: "not_configured", message: "Refresh is not set up." } }, { status: 503 });
  if (!revalidateAuthorized(req.headers.get("authorization"), process.env.REVALIDATE_SECRET)) {
    return NextResponse.json({ error: { code: "unauthorized", message: "Not allowed." } }, { status: 401 });
  }
  revalidateTag("catalog");
  revalidatePath("/", "layout");
  return NextResponse.json({ revalidated: true, at: new Date().toISOString() });
}
