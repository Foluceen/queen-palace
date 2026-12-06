import type { ImageLoaderProps } from "next/image";

/**
 * next/image loader that resizes on the VPS (imgproxy) instead of Vercel's image optimizer.
 * URLs stay on the shop's own domain (/img/...): vercel.json rewrites them to the VPS and lets
 * Vercel's CDN keep each size, so the VPS resizes an image once per size.
 * Only used when NEXT_PUBLIC_IMAGE_PROXY=1 (see next.config.ts).
 */
export default function vpsImageLoader({ src, width, quality }: ImageLoaderProps): string {
  // The site's own images (/media/...) are already sized WebP files, and Vercel's bot challenge
  // blocks server-to-server fetches of them, so they're served as they are.
  if (src.startsWith("/")) return `${src}${src.includes("?") ? "&" : "?"}w=${width}`;
  return `/img/insecure/rs:fit:${width}:0:0/q:${quality ?? 75}/plain/${encodeURIComponent(src)}@webp`;
}
