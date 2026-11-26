"use client";

import { usePathname } from "next/navigation";
import { openWhileClosed } from "@/lib/store-closed";
import type { StoreClosed } from "@/lib/types";

/**
 * While "Store closed" is on, every shop page shows the closed notice instead. Order status,
 * order tracking and the policy pages stay reachable. Checkout is also refused by the backend,
 * so this is not the only safeguard.
 */
export function StoreClosedGate({ closed, policySlugs, closedPage, children }: { closed: StoreClosed; policySlugs: string[]; closedPage: React.ReactNode; children: React.ReactNode }) {
  const pathname = usePathname() ?? "/";
  if (closed.enabled && !openWhileClosed(pathname, policySlugs)) return <main id="main">{closedPage}</main>;
  return <>{children}</>;
}
