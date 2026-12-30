/** Shared label maps so every admin screen shows the same words for a status. */

export function paymentStatusLabel(status: string): string {
  if (status === "succeeded") return "Successful";
  if (status === "failed") return "Failed";
  return "Pending";
}

export function bookingStatusLabel(status: string): string {
  switch (status) {
    case "upcoming":
    case "confirmed":
      return "Confirmed";
    case "completed":
    case "delivered":
      return "Completed";
    case "in-transit":
    case "checked-in":
      return "Active";
    case "cancelled":
    case "expired":
      return "Cancelled";
    case "pending":
      return "Pending";
    default:
      return status;
  }
}

export function invoiceStatusLabel(status: string): string {
  if (status === "paid") return "Successful";
  if (status === "void") return "Failed";
  return "Outstanding";
}

export function providerStatusLabel(isVerified: boolean, accountStatus: string): string {
  if (accountStatus === "suspended") return "Cancelled";
  return isVerified ? "Approved" : "Pending";
}

export function providerTypeLabel(type: string): string {
  return type === "individual" ? "Individual" : "Company";
}

/** Turns a business type name (Bus Operator, Event Organizer, ...) into the short service label. */
export function serviceLabel(businessTypeName?: string | null): string {
  const name = (businessTypeName ?? "").toLowerCase();
  if (!name) return "—";
  if (name.includes("bus")) return "Buses";
  if (name.includes("tour")) return "Tours";
  if (name.includes("event")) return "Events";
  if (name.includes("parcel") || name.includes("courier") || name.includes("logist")) return "Parcels";
  if (name.includes("flight") || name.includes("airline")) return "Flights";
  return businessTypeName ?? "—";
}

export function channelTypeLabel(kind: string): string {
  if (kind === "agent") return "Agent";
  if (kind === "counter") return "Counter";
  return "Retailer";
}

export function gatewayName(provider: string): string {
  if (!provider) return "—";
  if (provider.toLowerCase() === "paychangu") return "PayChangu";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/** Parses the period field: "YYYY-MM", a month name like "December", or blank / "all". */
export function parsePeriod(raw: string | null): { start: Date | null; end: Date | null; label: string } {
  const value = (raw ?? "").trim();
  if (!value || value.toLowerCase() === "all") {
    return { start: null, end: null, label: "All time" };
  }

  const yyyyMm = /^(\d{4})-(\d{1,2})$/.exec(value);
  if (yyyyMm) {
    const year = Number(yyyyMm[1]);
    const month = Number(yyyyMm[2]) - 1;
    const start = new Date(Date.UTC(year, month, 1));
    const end = new Date(Date.UTC(year, month + 1, 1));
    return { start, end, label: value };
  }

  const monthNames = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
  ];
  const lower = value.toLowerCase();
  const monthIndex = monthNames.findIndex((m) => m === lower || m.slice(0, 3) === lower);
  if (monthIndex >= 0) {
    const year = new Date().getUTCFullYear();
    const start = new Date(Date.UTC(year, monthIndex, 1));
    const end = new Date(Date.UTC(year, monthIndex + 1, 1));
    return { start, end, label: value };
  }

  return { start: null, end: null, label: value };
}
