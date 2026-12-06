// Map styles for the "Find the Queen" section (the map script itself loads only when needed).
import "leaflet/dist/leaflet.css";
import { ModeBanner } from "@/components/ModeBanner";
import { BrandStyle } from "@/components/store/BrandStyle";
import { CartDrawer } from "@/components/store/cart/CartDrawer";
import { CartProvider } from "@/components/store/cart/CartProvider";
import { FloatingWhatsApp } from "@/components/store/FloatingWhatsApp";
import { Footer } from "@/components/store/Footer";
import { Header } from "@/components/store/Header";
import { StoreClosedGate } from "@/components/store/closed/StoreClosedGate";
import { StoreClosedPage } from "@/components/store/closed/StoreClosedPage";
import { POLICY_ALIASES, POLICY_PAGES } from "@/lib/policies";
import { WishlistProvider } from "@/components/store/WishlistProvider";
import { unstable_rethrow } from "next/navigation";
import { orderCollections } from "@/lib/collections";
import { storeNavigation } from "@/lib/navigation";
import { getNavigation, getSettings, storefront } from "@/lib/data/storefront";
import type { Collection } from "@/lib/types";
import "./store.css";

/** Menus never take the layout down: without collections the menu just has fewer links. */
async function navCollections(): Promise<Collection[]> {
  try {
    return orderCollections(await storefront().collections());
  } catch (err) {
    unstable_rethrow(err);
    return [];
  }
}

/** Policy pages stay reachable while the store is closed. */
const POLICY_SLUGS = [...Object.keys(POLICY_PAGES), ...Object.keys(POLICY_ALIASES)];

// Every page refresh is an ISR write (Vercel bills these). Pages refresh when the VPS backend
// calls /api/revalidate after an admin change; the timed refresh is only a safety net, set by
// CATALOG_REVALIDATE_SECONDS (the data cache lifetime, which caps this value).
export const revalidate = 86400;

export default async function StoreLayout({ children }: { children: React.ReactNode }) {
  const [settings, rawNavigation, collections] = await Promise.all([getSettings(), getNavigation(), navCollections()]);
  const navigation = storeNavigation(rawNavigation, collections);
  return (
    <CartProvider>
      <WishlistProvider>
        <BrandStyle settings={settings} />
        <StoreClosedGate closed={settings.storeClosed} policySlugs={POLICY_SLUGS} closedPage={settings.storeClosed.enabled ? <StoreClosedPage closed={settings.storeClosed} settings={settings} /> : null}>
          <a href="#main" className="skip-link">
            Skip to content
          </a>
          <ModeBanner />
          <Header settings={settings} navigation={navigation} />
          <main id="main" tabIndex={-1}>
            {children}
          </main>
          <Footer settings={settings} navigation={navigation} />
          <FloatingWhatsApp settings={settings} />
          <CartDrawer />
        </StoreClosedGate>
      </WishlistProvider>
    </CartProvider>
  );
}
