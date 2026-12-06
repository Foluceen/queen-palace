import { createPublicKey, timingSafeEqual, verify } from "node:crypto";

/**
 * Public half of the store server's signing key (the private key never leaves
 * /etc/queen-palace/storefront-revalidate.key on the API server). Not a secret.
 */
const BACKEND_PUBLIC_KEY = createPublicKey(`-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAVKXsy4nzxKmwwsKTaciXFtX9xLUp1nuzGJq6U34/OUo=
-----END PUBLIC KEY-----`);

/** Signed requests older (or further ahead) than this are refused. */
const MAX_SKEW_MS = 5 * 60 * 1000;

/**
 * The backend signs `revalidate:<timestamp ms>` with Ed25519 and sends
 * X-Revalidate-Timestamp and X-Revalidate-Signature (base64).
 */
export function signatureAuthorized(timestamp: string | null, signature: string | null, now: number = Date.now()): boolean {
  if (!timestamp || !signature || !/^\d{13}$/.test(timestamp)) return false;
  if (Math.abs(now - Number(timestamp)) > MAX_SKEW_MS) return false;
  try {
    return verify(null, Buffer.from(`revalidate:${timestamp}`), BACKEND_PUBLIC_KEY, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

/**
 * Optional fallback: `Authorization: Bearer <secret>` against REVALIDATE_SECRET (server-only env).
 * With no secret configured this path is off.
 */
export function revalidateAuthorized(header: string | null, secret: string | undefined): boolean {
  if (!secret || secret.length < 24 || !header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const want = Buffer.from(secret);
  return given.length === want.length && timingSafeEqual(given, want);
}
