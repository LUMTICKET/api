"use client";

import { useEffect } from "react";
import { X } from "lucide-react";
import CheckoutPanel from "@/components/CheckoutPanel";
import type { Listing } from "@/lib/api";
import type { SeatChoice } from "@/components/SeatPicker";

export default function BuyModal({
  item,
  busChoice,
  onClose,
  onPurchased,
}: {
  item: Listing;
  busChoice: SeatChoice | null;
  onClose: () => void;
  onPurchased?: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [onClose]);

  return (
    <div className="lum-modal-backdrop" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="lum-modal-card" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="lum-modal-close" aria-label="Close" onClick={onClose}>
          <X size={18} />
        </button>
        <CheckoutPanel
          item={item}
          initialBusChoice={busChoice}
          onDone={() => {
            onPurchased?.();
            onClose();
          }}
        />
      </div>
    </div>
  );
}