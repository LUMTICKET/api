"use client";

import { ArrowUpRight } from "lucide-react";
import Logo from "@/components/Logo";

export default function SiteNav() {
  return (
    <header className="gl-nav-shell">
      <nav className="gl-nav" aria-label="Main navigation">
        <Logo />

        <div className="gl-nav-links">
          <a href="/#explore" className="is-active">
            Explore
          </a>
          <a href="/tickets?tab=buses">Bus trips</a>
          <a href="/tickets?tab=events">Events</a>
        </div>

        <div className="gl-nav-actions">
          <a
            href="https://business.lumticket.com"
            className="gl-nav-partner"
            target="_blank"
            rel="noopener noreferrer"
          >
            For business
          </a>
          <a href="/tickets" className="gl-btn-dark gl-nav-cta">
            <span>Book a trip</span>
            <ArrowUpRight size={16} />
          </a>
        </div>
      </nav>
    </header>
  );
}
