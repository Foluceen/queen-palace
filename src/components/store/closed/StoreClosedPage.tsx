import { Logo } from "@/components/brand/Logo";
import { Icon } from "@/components/ui/Icon";
import { whatsappHref } from "@/lib/contact";
import type { StoreClosed, StoreSettings } from "@/lib/types";
// Used by the storefront and by the admin preview, so it lives with the component.
import "./store-closed.css";

type Props = {
  closed: StoreClosed;
  settings: Pick<StoreSettings, "name" | "whatsapp" | "social">;
  /** Admin preview: rendered inside a card instead of filling the screen. */
  preview?: boolean;
};

/** Full-page notice shown instead of the shop while "Store closed" is switched on in admin. */
export function StoreClosedPage({ closed, settings, preview }: Props) {
  const wa = whatsappHref(settings, `Hi ${settings.name}, I'd like to place an order.`);
  const Heading = preview ? "p" : "h1";

  return (
    <div className={`store-closed${preview ? " store-closed--preview" : ""}`}>
      <div className="store-closed__glow" aria-hidden />
      <div className="store-closed__inner">
        <Logo variant="horizontal" title={settings.name} className="store-closed__logo" />
        <span className="store-closed__rule" aria-hidden />
        <Heading className="store-closed__title">{closed.title}</Heading>
        <p className="store-closed__message">{closed.message}</p>
        {wa ? (
          <div className="store-closed__actions">
            <a className="btn" href={wa} target="_blank" rel="noopener noreferrer" tabIndex={preview ? -1 : undefined}>
              <Icon name="whatsapp" size={18} /> Chat on WhatsApp
            </a>
          </div>
        ) : null}
        {settings.social.instagram || settings.social.tiktok ? (
          <p className="store-closed__social">
            Follow us for updates:{" "}
            {settings.social.instagram ? (
              <a href={settings.social.instagram} target="_blank" rel="noopener noreferrer" tabIndex={preview ? -1 : undefined}>
                Instagram
              </a>
            ) : null}
            {settings.social.instagram && settings.social.tiktok ? " · " : null}
            {settings.social.tiktok ? (
              <a href={settings.social.tiktok} target="_blank" rel="noopener noreferrer" tabIndex={preview ? -1 : undefined}>
                TikTok
              </a>
            ) : null}
          </p>
        ) : null}
      </div>
    </div>
  );
}
