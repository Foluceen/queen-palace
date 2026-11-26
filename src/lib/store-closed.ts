import type { StoreClosed } from "@/lib/types";

export const CLOSED_DEFAULTS: StoreClosed = {
  enabled: false,
  title: "We'll be back soon",
  message: "We're updating our prices and collections. The website will be open again soon. Chat with us on WhatsApp in the meantime.",
  reopensAt: null,
};

/** Reads the setting from the API, tolerating older backends that don't send it. */
export function normalizeStoreClosed(raw: unknown): StoreClosed {
  if (!raw || typeof raw !== "object") return { ...CLOSED_DEFAULTS };
  const r = raw as Record<string, unknown>;
  const text = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v.trim() : fallback);
  const at = typeof r.reopensAt === "string" && !Number.isNaN(Date.parse(r.reopensAt)) ? r.reopensAt : null;
  return { enabled: r.enabled === true, title: text(r.title, CLOSED_DEFAULTS.title), message: text(r.message, CLOSED_DEFAULTS.message), reopensAt: at };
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

/** "3 days 4 hours", "2 hours 5 minutes", "12 minutes", or null once the time has passed. */
export function timeUntil(iso: string | null, now: number = Date.now()): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso) - now;
  if (!(ms > 0)) return null;
  const mins = Math.ceil(ms / 60000);
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  const part = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (d) return [part(d, "day"), h ? part(h, "hour") : ""].filter(Boolean).join(" ");
  if (h) return [part(h, "hour"), m ? part(m, "minute") : ""].filter(Boolean).join(" ");
  return part(m, "minute");
}
