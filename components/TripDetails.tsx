"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Bus, Loader2, MapPin, Navigation, RefreshCw, Star, Ticket } from "lucide-react";
import SiteNav from "@/components/SiteNav";
import TicketBackdrop from "@/components/TicketBackdrop";
import BuyModal from "@/components/BuyModal";
import dynamic from "next/dynamic";
const TripMap = dynamic(() => import("@/components/TripMap"), { ssr: false, loading: () => <div className="lum-map-placeholder"><span>Loading map…</span></div> });
import type { SeatChoice } from "@/components/SeatPicker";
import { fetchEvents, fetchRoutes, formatMoney, type Listing } from "@/lib/api";
import { geocode, getUserLocation, type Coords } from "@/lib/geo";
import { loadBusChoice, saveBusChoice, clearBusChoice } from "@/lib/busChoice";

type State = { phase: "loading" } | { phase: "error" } | { phase: "missing" } | { phase: "ready"; item: Listing };

export default function TripDetails({ listingKey }: { listingKey: string }) {
  const [state, setState] = useState<State>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [user, setUser] = useState<Coords | null>(null);
  const [destination, setDestination] = useState<Coords | null>(null);
  const [geoLoading, setGeoLoading] = useState(true);
  const [busChoice, setBusChoice] = useState<SeatChoice | null>(null);
  const [buyOpen, setBuyOpen] = useState(false);

  useEffect(() => {
    setBusChoice(loadBusChoice(listingKey));
  }, [listingKey]);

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

  const item = state.phase === "ready" ? state.item : null;

  // Destination / origin text for a bus route.
  const destinationName = useMemo(() => {
    if (!item) return "";
    if (item.routeId !== undefined) {
      const parts = item.title.split("→").map((s) => s.trim());
      return parts[1] || parts[0] || item.place || "";
    }
    return item.place ?? item.title;
  }, [item]);

  const originName = useMemo(() => {
    if (!item || item.routeId === undefined) return item?.place ?? "";
    const parts = item.title.split("→").map((s) => s.trim());
    return parts[0] || item.place || "";
  }, [item]);

  const loadGeo = useCallback(async () => {
    setGeoLoading(true);
    const [u, d] = await Promise.all([getUserLocation(), geocode(destinationName)]);
    setUser(u);
    setDestination(d);
    setGeoLoading(false);
  }, [destinationName]);

  useEffect(() => {
    if (state.phase === "ready") void loadGeo();
  }, [state.phase, loadGeo]);

  if (state.phase === "loading") {
    return (
      <div className="lum-page gl-page">
        <TicketBackdrop />
        <SiteNav />
        <section className="lum-checkout-page">
          <div className="lum-checkout-layout" aria-busy="true">
            <div className="lum-skeleton lum-checkout-skel" />
            <div className="lum-skeleton lum-checkout-skel" />
          </div>
        </section>
      </div>
    );
  }

  if (state.phase === "error" || state.phase === "missing" || !item) {
    return (
      <div className="lum-page gl-page">
        <TicketBackdrop />
        <SiteNav />
        <section className="lum-checkout-page">
          <Link href="/tickets" className="lum-back-link" aria-label="Back to trips">
            <ArrowLeft size={18} />
          </Link>
          <div className="lum-empty-state" role="status">
            <p>{state.phase === "error" ? "We couldn't load this trip." : "This trip is no longer available."}</p>
            <button className="lum-button-outline-sm lum-retry" onClick={() => setAttempt((n) => n + 1)}>
              <RefreshCw size={15} />
              <span>Try again</span>
            </button>
          </div>
        </section>
      </div>
    );
  }

  const isBus = item.routeId !== undefined;
  const routeRating = item.meta.find((m) => m.includes("★"));

  return (
    <div className="lum-page gl-page">
      <TicketBackdrop />
      <SiteNav />

      <section className="lum-checkout-page">
        <Link href="/tickets?tab=buses" className="lum-back-link" aria-label="Back to trips">
          <ArrowLeft size={18} />
        </Link>

        <div className="lum-tripdetails">
          <header className="lum-tripdetails-head">
            <h2>{isBus ? destinationName : item.title}</h2>
          </header>

          {/* Map */}
          <div className="lum-map-card glass-panel">
            <div className="lum-map-head">
              <span><MapPin size={16} /> Route map</span>
              <button type="button" className="lum-link-button" onClick={loadGeo} disabled={geoLoading} aria-label="Refresh location">
                {geoLoading ? <Loader2 className="lum-spin" size={14} /> : <Navigation size={14} />}
              </button>
            </div>
            {geoLoading ? (
              <div className="lum-map-placeholder" aria-busy="true">
                <Loader2 className="lum-spin" size={24} />
                <span>Finding your location and destination…</span>
              </div>
            ) : (
              <TripMap user={user} destination={destination} destinationLabel={destinationName} />
            )}

          </div>

          {/* Select seat card */}
          <div className="lum-selectseat-card glass-panel">
            <div className="lum-selectseat-info">
              <Bus size={20} />
              <div>
                <small>
                  {busChoice
                    ? `Seats ${busChoice.seats.join(", ")} · ${new Date(busChoice.departure.departureAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}`
                    : "Pick a departure and your preferred seat on the bus."}
                </small>
              </div>
            </div>
            {busChoice ? (
              <button type="button" className="lum-link-button" onClick={() => { clearBusChoice(listingKey); setBusChoice(null); }}>
                Change
              </button>
            ) : null}
            <Link
              href={`/seats/${encodeURIComponent(listingKey)}`}
              className="gl-btn-dark lum-selectseat-btn"
            >
              <span>{busChoice ? "Change seat" : "Select seat"}</span>
            </Link>
          </div>

          {/* Buy button */}
          <button
            type="button"
            className="lum-button-gold lum-buy-btn"
            disabled={isBus && !busChoice}
            onClick={() => setBuyOpen(true)}
          >
            <span>{isBus ? (busChoice ? `Buy · ${formatMoney((busChoice.departure.price) * busChoice.seats.length, item.currency)}` : "Buy") : `Buy · ${formatMoney(item.fromPrice, item.currency)}`}</span>
          </button>
          {isBus && !busChoice && (
            <p className="lum-form-hint">Select a seat first to continue.</p>
          )}

          <p className="lum-form-fineprint">
            From {formatMoney(item.fromPrice, item.currency)} · {item.meta.filter((m) => !m.includes("★")).join(" · ")}
          </p>
        </div>
      </section>

      {buyOpen && (
        <BuyModal
          item={item}
          busChoice={busChoice}
          onClose={() => setBuyOpen(false)}
          onPurchased={() => {
            clearBusChoice(listingKey);
            setBusChoice(null);
          }}
        />
      )}
    </div>
  );
}
