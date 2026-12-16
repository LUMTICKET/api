import Marketplace from "@/components/Marketplace";
import SiteNav from "@/components/SiteNav";
import TicketBackdrop from "@/components/TicketBackdrop";

export default function HomePage() {
  return (
    <div className="lum-page gl-page">
      <TicketBackdrop />
      <SiteNav />
      <div className="gl-shell">
        <Marketplace />
      </div>
    </div>
  );
}
