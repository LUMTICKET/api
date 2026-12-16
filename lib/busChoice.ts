import type { SeatChoice } from "@/components/SeatPicker";

const keyFor = (listingKey: string) => `lum-bus-choice-${listingKey}`;

export function loadBusChoice(listingKey: string): SeatChoice | null {
  try {
    const raw = sessionStorage.getItem(keyFor(listingKey));
    if (!raw) return null;
    const v = JSON.parse(raw) as SeatChoice;
    if (!v?.departure?.id || !Array.isArray(v.seats)) return null;
    return v;
  } catch {
    return null;
  }
}

export function saveBusChoice(listingKey: string, choice: SeatChoice) {
  try {
    sessionStorage.setItem(keyFor(listingKey), JSON.stringify(choice));
  } catch {
    /* ignore */
  }
}

export function clearBusChoice(listingKey: string) {
  try {
    sessionStorage.removeItem(keyFor(listingKey));
  } catch {
    /* ignore */
  }
}