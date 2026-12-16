import type { Metadata } from "next";
import Marketplace from "@/components/Marketplace";
import SiteNav from "@/components/SiteNav";
import TicketBackdrop from "@/components/TicketBackdrop";

export const metadata: Metadata = { title: "Trips & events" };

type Tab = "All" | "Buses" | "Events";

export default async function TicketsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}) {
  const { tab } = await searchParams;
  const initialTab: Tab = tab === "buses" ? "Buses" : tab === "events" ? "Events" : "All";

  return (
    <div className="lum-page gl-page">
      <TicketBackdrop />
      <SiteNav />
      <div className="gl-shell">
        <Marketplace variant="trips" initialTab={initialTab} />
      </div>
    </div>
  );
}
