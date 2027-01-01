import { NextRequest, NextResponse } from "next/server";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getCurrentAgent } from "@/lib/agent-pos";
import { buildAgentTickets } from "@/lib/agent-tickets";
import { renderTicketPng } from "@/lib/ticket-image";

/**
 * GET /api/agent-pos/tickets/:reference/image?i=<index>&layout=tall|wide
 * PNG image of one ticket of the signed-in agent's paid sale, ready to print.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  try {
    await ensureOperationalSchema();
    const who = await getCurrentAgent(req);
    if (!who.ok) return NextResponse.json({ error: who.error }, { status: who.status });

    const { reference } = await params;
    const built = await buildAgentTickets(reference, who.actor.user.id);
    if (!built) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });

    const index = Math.max(0, Number(new URL(req.url).searchParams.get("i")) || 0);
    const ticket = built.tickets[index];
    if (!ticket) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
    const layout = new URL(req.url).searchParams.get("layout") === "wide" ? "wide" : "tall";

    const png = await renderTicketPng(ticket.data, layout);
    return new NextResponse(new Uint8Array(png), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "private, no-store",
        "X-Ticket-Count": String(built.tickets.length),
      },
    });
  } catch (err) {
    console.error("Agent POS ticket image error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
