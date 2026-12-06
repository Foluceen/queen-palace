import type { ImageLoaderProps } from "next/image";

const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.queenluxuryhair.store").replace(/\/+$/, "");

/**
 * next/image loader that resizes on the VPS (imgproxy) instead of Vercel's image optimizer.
 * URLs stay on the shop's own domain (/img/...): vercel.json rewrites them to the VPS and lets
 * Vercel's CDN keep each size, so the VPS resizes an image once per size.
 * Only used when NEXT_PUBLIC_IMAGE_PROXY=1 (see next.config.ts).
 */
export default function vpsImageLoader({ src, width, quality }: ImageLoaderProps): string {
  const source = src.startsWith("/") ? `${site}${src}` : src;
  return `/img/insecure/rs:fit:${width}:0:0/q:${quality ?? 75}/plain/${encodeURIComponent(source)}@webp`;
}
