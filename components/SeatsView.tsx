"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Loader2, RefreshCw } from "lucide-react";
import SiteNav from "@/components/SiteNav";
import TicketBackdrop from "@/components/TicketBackdrop";
import SeatPicker, { type SeatChoice } from "@/components/SeatPicker";
import { fetchEvents, fetchRoutes, type Listing } from "@/lib/api";
import { saveBusChoice } from "@/lib/busChoice";
import { useRouter } from "next/navigation";

export default function SeatsView({ listingKey }: { listingKey: string }) {
  const router = useRouter();
  const [item, setItem] = useState<Listing | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setFailed(false);
    (async () => {
      const [events, routes] = await Promise.allSettled([fetchEvents(), fetchRoutes()]);
      if (!alive) return;
      const all = [...(routes.status === "fulfilled" ? routes.value : []), ...(events.status === "fulfilled" ? events.value : [])];
      const found = all.find((i) => i.key === listingKey) ?? null;
      setItem(found);
      if (!found && events.status === "rejected" && routes.status === "rejected") setFailed(true);
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [listingKey, attempt]);

  return (
    <div className="lum-page gl-page">
      <TicketBackdrop />
      <SiteNav />
      <section className="lum-checkout-page">
        <Link href="/tickets?tab=buses" className="lum-back-link" aria-label="Back to trips">
          <ArrowLeft size={18} />
        </Link>
        {loading ? (
          <div className="lum-checkout-layout" aria-busy="true">
            <div className="lum-skeleton lum-checkout-skel" />
          </div>
        ) : failed || !item ? (
          <div className="lum-empty-state" role="alert">
            <p>We couldn&apos;t load this trip.</p>
            <button className="lum-button-outline-sm lum-retry" onClick={() => setAttempt((n) => n + 1)}>
              <RefreshCw size={15} />
              <span>Try again</span>
            </button>
          </div>
        ) : (
          <div className="lum-seatpage">
            <header className="lum-tripdetails-head" />
            <div className="lum-seatpanel glass-panel">
              <SeatPicker
                routeId={item.routeId!}
                onConfirm={(choice: SeatChoice) => {
                  saveBusChoice(listingKey, choice);
                  router.push(`/trip/${encodeURIComponent(listingKey)}`);
                }}
              />
            </div>
          </div>
        )}
      </section>
    </div>
  );
}