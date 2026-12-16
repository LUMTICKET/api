"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, RefreshCw } from "lucide-react";
import SiteNav from "@/components/SiteNav";
import TicketBackdrop from "@/components/TicketBackdrop";
import CheckoutPanel from "@/components/CheckoutPanel";
import { TicketSVG } from "@/components/TicketArt";
import { fetchEvents, fetchRoutes, formatMoney, type Listing } from "@/lib/api";

const STATUS_LABEL: Record<string, string> = {
  "on-sale": "On sale",
  "selling-fast": "Selling fast",
  "sold-out": "Sold out",
};

type State = { phase: "loading" } | { phase: "error" } | { phase: "missing" } | { phase: "ready"; item: Listing };

export default function CheckoutView({ listingKey }: { listingKey: string }) {
  const [state, setState] = useState<State>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setState({ phase: "loading" });
    (async () => {
      const [events, routes] = await Promise.allSettled([fetchEvents(), fetchRoutes()]);
      if (!alive) return;
      const all = [
        ...(routes.status === "fulfilled" ? routes.value : []),
        ...(events.status === "fulfilled" ? events.value : []),
      ];
      const item = all.find((i) => i.key === listingKey);
      if (item) setState({ phase: "ready", item });
      else if (events.status === "rejected" || routes.status === "rejected") setState({ phase: "error" });
      else setState({ phase: "missing" });
    })();
    return () => {
      alive = false;
    };
  }, [listingKey, attempt]);

  return (
    <div className="lum-page gl-page gl-checkout-root">
      <TicketBackdrop />
      <SiteNav />

      <section className="lum-checkout-page">
        <Link href="/tickets" className="lum-back-link" aria-label="Back to trips">
          <ArrowLeft size={18} />
        </Link>

        {state.phase === "loading" && (
          <div className="lum-checkout-layout" aria-busy="true">
            <div className="lum-skeleton lum-checkout-skel" />
            <div className="lum-skeleton lum-checkout-skel" />
          </div>
        )}

        {state.phase === "error" && (
          <div className="lum-empty-state" role="alert">
            <p>We couldn&apos;t load this ticket right now.</p>
            <button className="lum-button-outline-sm lum-retry" onClick={() => setAttempt((n) => n + 1)}>
              <RefreshCw size={15} />
              <span>Try again</span>
            </button>
          </div>
        )}

        {state.phase === "missing" && (
          <div className="lum-empty-state" role="status">
            <p>This ticket is no longer available.</p>
            <Link href="/tickets" className="lum-button-outline-sm lum-retry">
              <span>Browse tickets</span>
            </Link>
          </div>
        )}

        {state.phase === "ready" && <CheckoutBody item={state.item} />}
      </section>
    </div>
  );
}

function CheckoutBody({ item }: { item: Listing }) {
  const rows: [string, string][] = [
    ["Type", item.group],
    ["Date", item.startsAt ? new Date(item.startsAt).toLocaleDateString("en-GB", { dateStyle: "full" }) : "Pick a departure"],
    ["Where", item.place ?? "—"],
    ["Operator", item.operator ?? "LumTicket partner"],
    ["Availability", STATUS_LABEL[item.status] ?? item.status],
    ["Price", `From ${formatMoney(item.fromPrice, item.currency)}`],
  ];

  return (
    <div className="lum-checkout-layout">
      <aside className="lum-checkout-summary">
        {item.image && (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="lum-preview-poster" src={item.image} alt={`${item.title} poster`} />
        )}
        {item.routeId !== undefined && (
          <div className="lum-checkout-ticket">
            <TicketSVG item={item} />
          </div>
        )}
        <dl className="lum-ticket-details">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        {item.meta.length > 0 && (
          <ul className="lum-ticket-chips">
            {item.meta.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        )}
      </aside>

      <CheckoutPanel item={item} />
    </div>
  );
}
