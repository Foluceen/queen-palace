import { timingSafeEqual } from "node:crypto";

/**
 * Checks `Authorization: Bearer <secret>` against REVALIDATE_SECRET (a server-only env var shared
 * with the backend). With no secret configured the refresh route stays switched off.
 */
export function revalidateAuthorized(header: string | null, secret: string | undefined): boolean {
  if (!secret || secret.length < 24 || !header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const want = Buffer.from(secret);
  return given.length === want.length && timingSafeEqual(given, want);
}
