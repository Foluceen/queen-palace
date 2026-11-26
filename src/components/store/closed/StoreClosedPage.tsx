"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Logo } from "@/components/brand/Logo";
import { Icon } from "@/components/ui/Icon";
import { whatsappHref } from "@/lib/contact";
import { timeUntil } from "@/lib/store-closed";
import type { StoreClosed, StoreSettings } from "@/lib/types";
// Used by the storefront and by the admin preview, so it lives with the component.
import "./store-closed.css";

type Props = {
  closed: StoreClosed;
  settings: Pick<StoreSettings, "name" | "whatsapp" | "social">;
  /** Admin preview: rendered inside a card instead of filling the screen. */
  preview?: boolean;
};

const reopenFormat = new Intl.DateTimeFormat("en-NG", { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit", timeZone: "Africa/Lagos" });

/** Full-page notice shown instead of the shop while "Store closed" is switched on in admin. */
export function StoreClosedPage({ closed, settings, preview }: Props) {
  // The countdown is worked out in the browser only, so the server and browser render the same HTML.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);
  const left = now === null ? null : timeUntil(closed.reopensAt, now);
  const reopens = closed.reopensAt && !Number.isNaN(Date.parse(closed.reopensAt)) ? reopenFormat.format(new Date(closed.reopensAt)) : null;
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
        {reopens ? (
          <p className="store-closed__reopen">
            <Icon name="clock" size={18} />
            <span>
              Reopening {reopens}
              {left ? <span className="store-closed__left"> · in {left}</span> : null}
            </span>
          </p>
        ) : null}
        <div className="store-closed__actions">
          {wa ? (
            <a className="btn" href={wa} target="_blank" rel="noopener noreferrer" tabIndex={preview ? -1 : undefined}>
              <Icon name="whatsapp" size={18} /> Chat on WhatsApp
            </a>
          ) : null}
          <Link className="btn btn--ghost" href="/track" tabIndex={preview ? -1 : undefined}>
            Track an order
          </Link>
        </div>
        {settings.social.instagram || settings.social.tiktok ? (
          <p className="store-closed__social">
            Follow us for the reopening:{" "}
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
