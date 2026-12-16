import { sql } from "drizzle-orm";
import { db } from "@/lib/db";

/**
 * Shared helpers for event ticket configuration.
 * Sales windows and per-ticket limits live on ticket_types; events add
 * sales_paused for the pause-sales action. All columns are added by
 * ensureOperationalSchema() so old rows keep working (null window = open).
 */

export interface EventTicketInput {
  id?: number;
  name?: string;
  price?: number;
  currency?: string;
  perks?: string[];
  description?: string | null;
  capacity?: number;
  salesOpensAt?: string | null;
  salesClosesAt?: string | null;
  maxPerPurchase?: number | null;
}

export function parseTicketDate(value: unknown): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Validates one ticket input. Returns an error message, or null when it is usable. */
export function validateEventTicket(ticket: EventTicketInput, opts: { requireCapacity?: boolean } = {}): string | null {
  if (!ticket.name?.trim()) return "Each ticket needs a name";
  const price = Number(ticket.price);
  if (!Number.isInteger(price) || price < 0) return "Each ticket needs a name and a non-negative integer price";
  if (opts.requireCapacity || ticket.capacity !== undefined) {
    const capacity = Number(ticket.capacity);
    if (!Number.isInteger(capacity) || capacity <= 0) return "Each ticket needs a positive capacity";
  }
  if (ticket.maxPerPurchase !== undefined && ticket.maxPerPurchase !== null && ticket.maxPerPurchase !== ("" as unknown)) {
    const max = Number(ticket.maxPerPurchase);
    if (!Number.isInteger(max) || max <= 0) return "Maximum purchase quantity must be a whole number above zero";
  }
  const opens = parseTicketDate(ticket.salesOpensAt);
  const closes = parseTicketDate(ticket.salesClosesAt);
  if (opens === undefined) return "Check the sales opening date";
  if (closes === undefined) return "Check the sales closing date";
  if (opens && closes && closes <= opens) return "Sales closing date must be after the opening date";
  return null;
}

/** Normalises one validated ticket input into a ticket_types row (without eventId / remaining). */
export function eventTicketRow(ticket: EventTicketInput) {
  const opens = parseTicketDate(ticket.salesOpensAt);
  const closes = parseTicketDate(ticket.salesClosesAt);
  const max = ticket.maxPerPurchase === undefined || ticket.maxPerPurchase === null || (ticket.maxPerPurchase as unknown) === ""
    ? null
    : Number(ticket.maxPerPurchase);
  return {
    name: String(ticket.name).trim(),
    price: Number(ticket.price),
    currency: String(ticket.currency ?? "MWK").toUpperCase(),
    perks: Array.isArray(ticket.perks) ? ticket.perks.map(String) : [],
    description: ticket.description ? String(ticket.description) : null,
    salesOpensAt: opens ?? null,
    salesClosesAt: closes ?? null,
    maxPerPurchase: max,
  };
}

/** True when a ticket type is inside its sales window right now (null = no limit). */
export function isWithinSalesWindow(row: {
  salesOpensAt?: Date | string | null;
  salesClosesAt?: Date | string | null;
}, now = new Date()): boolean {
  const opens = row.salesOpensAt ? new Date(row.salesOpensAt) : null;
  const closes = row.salesClosesAt ? new Date(row.salesClosesAt) : null;
  if (opens && now < opens) return false;
  if (closes && now > closes) return false;
  return true;
}

/** Why a ticket type cannot be bought right now, or null when it can. */
export function ticketSaleBlock(row: {
  salesOpensAt?: Date | string | null;
  salesClosesAt?: Date | string | null;
  maxPerPurchase?: number | null;
}, quantity: number): string | null {
  if (!isWithinSalesWindow(row)) return "Ticket sales are not open for this ticket yet";
  if (row.maxPerPurchase && quantity > row.maxPerPurchase) {
    return `You can buy at most ${row.maxPerPurchase} of this ticket at a time`;
  }
  return null;
}

/** Refreshes the sales_paused column from status, for rows written before it existed. */
export async function syncPausedFlag(eventId: number, countAsPaused: boolean) {
  await db.execute(sql`
    UPDATE events SET sales_paused = ${countAsPaused} WHERE id = ${eventId}
  `);
}
