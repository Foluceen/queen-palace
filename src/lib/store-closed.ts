import type { StoreClosed } from "@/lib/types";

export const CLOSED_DEFAULTS: StoreClosed = {
  enabled: false,
  title: "We'll be back soon",
  message: "We're updating our prices and collections. The website will be open again soon. Chat with us on WhatsApp in the meantime.",
};

/** Reads the setting from the API, tolerating older backends that don't send it. */
export function normalizeStoreClosed(raw: unknown): StoreClosed {
  if (!raw || typeof raw !== "object") return { ...CLOSED_DEFAULTS };
  const r = raw as Record<string, unknown>;
  const text = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v.trim() : fallback);
  return { enabled: r.enabled === true, title: text(r.title, CLOSED_DEFAULTS.title), message: text(r.message, CLOSED_DEFAULTS.message) };
}

/**
 * Pages that stay reachable while the store is closed: order status (shoppers coming back from
 * Paystack, or following their email link), order tracking, and the policy pages.
 */
export function openWhileClosed(pathname: string, policySlugs: readonly string[]): boolean {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/track" || path.startsWith("/track/") || path.startsWith("/order/")) return true;
  const slug = path.split("/")[1] ?? "";
  return path.split("/").length === 2 && policySlugs.includes(slug);
}
