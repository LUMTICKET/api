import { NextRequest, NextResponse } from "next/server";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getCurrentAgent } from "@/lib/agent-pos";
import { buildAgentTickets } from "@/lib/agent-tickets";

/**
 * GET /api/agent-pos/tickets/:reference — the ticket list of one paid sale of the signed-in agent.
 * Each ticket has its reference, seat (bus) and title. The printable image is at
 * GET /api/agent-pos/tickets/:reference/image?i=<index>.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  try {
    await ensureOperationalSchema();
    const who = await getCurrentAgent(req);
    if (!who.ok) return NextResponse.json({ error: who.error }, { status: who.status });

    const { reference } = await params;
    const built = await buildAgentTickets(reference, who.actor.user.id);
    if (!built) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });

    const meta = (built.payment.metadata ?? {}) as Record<string, unknown>;
    return NextResponse.json({
      bookingReference: built.booking.reference,
      kind: built.booking.kind,
      title: built.booking.title,
      detail: built.booking.detail ?? "",
      amount: built.booking.amount,
      currency: built.booking.currency,
      scheduledFor: built.booking.scheduledFor,
      passengerLabel: built.booking.kind === "parcel" ? "Sender" : "Passenger",
      passengerName:
        typeof meta.passengerName === "string"
          ? String(meta.passengerName)
          : built.booking.kind === "parcel" && typeof meta.buyerName === "string"
            ? String(meta.buyerName)
            : "",
      recipientName: typeof meta.recipientName === "string" ? String(meta.recipientName) : "",
      tickets: built.tickets.map((t, index) => ({
        index,
        reference: t.reference,
        seat: t.seat ?? null,
        title: t.data.title,
        place: t.data.place,
        when: t.data.when,
        total: t.data.total,
      })),
    });
  } catch (err) {
    console.error("Agent POS ticket error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
