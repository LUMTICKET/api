"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bookmark,
  Bus,
  CalendarDays,
  LayoutGrid,
  Menu,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Star,
  Ticket,
  X,
} from "lucide-react";
import { LogoMark } from "@/components/Logo";
import { fetchEvents, fetchRoutes, formatMoney, type Listing } from "@/lib/api";

type Tab = "All" | "Buses" | "Events";
type Variant = "home" | "trips";

const TABS: { id: Tab; label: string; Icon: typeof LayoutGrid }[] = [
  { id: "All", label: "All", Icon: LayoutGrid },
  { id: "Buses", label: "Bus Travel", Icon: Bus },
  { id: "Events", label: "Events", Icon: CalendarDays },
];

const clean = (value?: string) => (value ?? "").replace(/\s+/g, " ").trim();

function splitRoute(title: string) {
  const [from, ...rest] = title.split("→").map(clean);
  return { from: from || clean(title), to: rest.join(" → ") };
}

function routeRating(item: Listing) {
  const value = item.meta.map((m) => m.match(/★\s*([\d.]+)/)?.[1]).find(Boolean);
  return value ?? null;
}

function formatDay(iso?: string) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export default function Marketplace({
  variant = "home",
  initialTab = "All",
}: {
  variant?: Variant;
  initialTab?: Tab;
}) {
  const [items, setItems] = useState<Listing[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [search, setSearch] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    const [events, routes] = await Promise.allSettled([fetchEvents(), fetchRoutes()]);
    const merged = [
      ...(routes.status === "fulfilled" ? routes.value : []),
      ...(events.status === "fulfilled" ? events.value : []),
    ].filter((item) => item.group === "Buses" || item.group === "Events");
    setItems(merged);
    if (events.status === "rejected") console.error("Could not load events:", events.reason);
    if (routes.status === "rejected") console.error("Could not load routes:", routes.reason);
    setFailed(events.status === "rejected" && routes.status === "rejected");
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return items.filter((item) => {
      if (tab !== "All" && item.group !== tab) return false;
      if (!term) return true;
      return [item.title, item.subtitle, item.operator, item.place, item.group, ...item.meta]
        .filter(Boolean)
        .some((field) => field!.toLowerCase().includes(term));
    });
  }, [items, tab, search]);

  function scrollToResults() {
    window.requestAnimationFrame(() => {
      document.getElementById("trips")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  function pickTab(next: Tab) {
    setTab(next);
    setMenuOpen(false);
    scrollToResults();
  }

  function focusSearch() {
    searchRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    searchRef.current?.focus({ preventScroll: true });
  }

  const resultsTitle =
    tab === "Events" ? "Upcoming Events" : tab === "Buses" ? "Outbound Trips" : "Trips & Events";
  const resultsKicker =
    tab === "Events" ? "Live near you" : tab === "Buses" ? "Choose your journey" : "Pick your next journey";
  const countLabel = `${filtered.length} ${
    tab === "Events"
      ? filtered.length === 1
        ? "event"
        : "events"
      : filtered.length === 1
        ? "trip"
        : "trips"
  }`;

  return (
    <div className="gl-explorer">
      {/* Mobile top bar, matching the app reference */}
      <div className="gl-mobile-top">
        {variant === "trips" ? (
          <Link href="/" className="gl-icon-btn" aria-label="Back to explore">
            <ArrowLeft size={20} />
          </Link>
        ) : (
          <Link href="/" className="gl-mobile-logo" aria-label="Lumticket home">
            <LogoMark size={24} />
          </Link>
        )}

        <div className="gl-mobile-actions">
          <button
            type="button"
            className="gl-icon-btn"
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            aria-expanded={menuOpen}
            aria-controls="gl-mobile-menu"
            onClick={() => setMenuOpen((open) => !open)}
          >
            {menuOpen ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>
      </div>

      {menuOpen && (
        <div id="gl-mobile-menu" className="gl-mobile-menu glass-panel">
          <button
            type="button"
            onClick={() => {
              setTab("All");
              setMenuOpen(false);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          >
            <span>Explore</span>
            <LayoutGrid size={17} />
          </button>
          <button type="button" onClick={() => pickTab("Buses")}>
            <span>Bus trips</span>
            <Bus size={17} />
          </button>
          <button type="button" onClick={() => pickTab("Events")}>
            <span>Events</span>
            <CalendarDays size={17} />
          </button>
          <a href="https://business.lumticket.com" target="_blank" rel="noopener noreferrer">
            <span>For business</span>
            <ArrowUpRight size={17} />
          </a>
        </div>
      )}

      {/* Hero copy */}
      <section className="gl-hero" id="explore">
        <p className="gl-welcome">{variant === "trips" ? "Hi, Welcome back" : "Hi, Welcome"}</p>
        <h1>{variant === "trips" ? "Find Your Next Trip" : "Explore New Bus Trips"}</h1>
      </section>

      <div className="gl-chips" role="tablist" aria-label="Ticket type">
        {TABS.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            aria-label={label}
            className={`gl-chip${tab === id ? " is-active" : ""}`}
            onClick={() => setTab(id)}
          >
            <span className="gl-chip-icon">
              <Icon size={19} />
            </span>
            <span className="gl-chip-label">{label}</span>
          </button>
        ))}
      </div>

      {/* Search + filter */}
      <div className="gl-search-row">
        <label className="gl-search">
          <Search size={19} aria-hidden="true" />
          <input
            ref={searchRef}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search a city, route or event"
            aria-label="Search trips and events"
          />
          {search && (
            <button
              type="button"
              className="gl-search-clear"
              aria-label="Clear search"
              onClick={() => setSearch("")}
            >
              <X size={15} />
            </button>
          )}
        </label>
        <button
          type="button"
          className={`gl-filter-toggle${tab === "Buses" ? " is-active" : ""}`}
          aria-pressed={tab === "Buses"}
          aria-label="Show bus trips only"
          onClick={() => setTab(tab === "Buses" ? "All" : "Buses")}
        >
          <SlidersHorizontal size={19} />
        </button>
      </div>

      {/* Results */}
      <section className="gl-results" id="trips" aria-live="polite">
        <div className="gl-results-head">
          <div>
            <span className="gl-kicker">{resultsKicker}</span>
            <h2>{resultsTitle}</h2>
          </div>
          <span className="gl-result-count glass-panel">{countLabel}</span>
        </div>

        {loading ? (
          <div className="gl-grid" aria-busy="true">
            {Array.from({ length: 4 }, (_, index) => (
              <div className="gl-trip-card gl-skeleton" key={index} />
            ))}
          </div>
        ) : failed ? (
          <div className="gl-empty glass-panel" role="alert">
            <span className="gl-empty-icon">
              <Ticket size={24} />
            </span>
            <h3>We couldn&apos;t load trips right now.</h3>
            <p>Check your connection and try again. Your search will be waiting.</p>
            <button type="button" className="gl-btn-dark" onClick={() => void load()}>
              <RefreshCw size={15} />
              <span>Try again</span>
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="gl-empty glass-panel" role="status">
            <span className="gl-empty-icon">
              <Search size={24} />
            </span>
            <h3>{items.length === 0 ? "No trips are on sale yet." : "Nothing matches that search."}</h3>
            <p>
              {items.length === 0
                ? "New routes and events will appear here as soon as they open."
                : "Try another city, route, or category."}
            </p>
            {items.length > 0 && (
              <button
                type="button"
                className="gl-btn-dark"
                onClick={() => {
                  setSearch("");
                  setTab("All");
                }}
              >
                <span>Clear filters</span>
              </button>
            )}
          </div>
        ) : (
          <div className="gl-grid">
            {filtered.map((item) => {
              const isBus = item.routeId !== undefined;
              const soldOut = item.status === "sold-out";
              const buyable = isBus ? item.fromPrice > 0 : !!item.tiers?.length;
              const disabled = soldOut || !buyable;
              const route = splitRoute(item.title);
              const rating = isBus ? routeRating(item) : null;
              const busFacts = item.meta.filter((fact) => fact.trim() && !fact.includes("★"));
              const eventDay = formatDay(item.startsAt);
              const name = clean(item.operator) || (isBus ? "Lumticket partner" : clean(item.title));
              const metaLine = isBus
                ? [route.from && route.to ? `${route.from} → ${route.to}` : "", busFacts[0] ?? ""]
                    .filter(Boolean)
                    .join(" · ")
                : [eventDay, clean(item.place)].filter(Boolean).join(" · ");

              return (
                <article className={`gl-trip-card${isBus ? " is-bus" : " is-event"}`} key={item.key}>
                  <div className="gl-trip-top">
                    <span className="gl-card-badge">
                      {isBus ? (
                        <>
                          <Star size={13} fill="currentColor" strokeWidth={0} />
                          {rating ?? "New"}
                        </>
                      ) : (
                        <>
                          <Ticket size={13} />
                          Event
                        </>
                      )}
                    </span>
                    <span className="gl-bookmark" aria-hidden="true">
                      <Bookmark size={19} />
                    </span>
                  </div>

                  <div className="gl-trip-visual">
                    {isBus ? (
                      item.image ? (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img
                          className="gl-bus-photo"
                          src={item.image}
                          alt={`${item.title} bus`}
                          loading="lazy"
                        />
                      ) : (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img
                          className="gl-bus-photo"
                          src="/images/bus-coach-dark.png"
                          alt=""
                          width={1248}
                          height={832}
                          loading="lazy"
                        />
                      )
                    ) : item.image ? (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        className="gl-event-poster"
                        src={item.image}
                        alt={`${item.title} poster`}
                        loading="lazy"
                      />
                    ) : (
                      <div className="gl-event-fallback" aria-hidden="true">
                        <Ticket size={40} strokeWidth={1.4} />
                        <span>{name || "Live event"}</span>
                      </div>
                    )}
                  </div>

                  <div className="gl-trip-foot">
                    <div className="gl-trip-info">
                      <h3 className="gl-operator">{name}</h3>
                      <p className="gl-trip-line">
                        <strong>{formatMoney(item.fromPrice, item.currency)}</strong>
                        {metaLine && <span>/ {metaLine}</span>}
                      </p>
                    </div>
                    {disabled ? (
                      <button type="button" className="gl-btn-dark" disabled>
                        <span>{soldOut ? "Sold out" : "Coming soon"}</span>
                      </button>
                    ) : (
                      <Link href={isBus ? `/trip/${encodeURIComponent(item.key)}` : `/checkout/${encodeURIComponent(item.key)}`} className="gl-btn-dark">
                        <span>{isBus ? "View details" : "Buy now"}</span>
                      </Link>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

    </div>
  );
}
