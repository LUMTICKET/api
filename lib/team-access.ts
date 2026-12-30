import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { ensureAuthSchema } from "@/lib/ensure-auth-schema";
import { businessProfiles, teamInvitations, teamMembers, teamRoles } from "@/drizzle/schema";

export type Level = "viewer" | "operator" | "admin";

export function toLevel(value: unknown): Level {
  const v = String(value ?? "").toLowerCase();
  if (v === "admin" || v === "full access") return "admin";
  if (v === "operator" || v === "editor") return "operator";
  return "viewer";
}

/** Tabs only the owner gets: they control money, identity and who has access. */
export const OWNER_ONLY_TABS = ["team", "access", "payments", "commission", "profile"];

export interface MemberAccess {
  ownerId: number;
  profileId: number;
  level: Level;
  tabs: string[];
}

/** Null for owners and accounts outside any team. Read on every request, so removal is immediate. */
export async function getMemberAccess(userId: number): Promise<MemberAccess | null> {
  await ensureAuthSchema();
  const [row] = await db
    .select({
      role: teamMembers.role,
      profileId: teamMembers.businessProfileId,
      ownerId: businessProfiles.userId,
      tabs: teamInvitations.tabs,
      roleTabs: teamRoles.permissions,
    })
    .from(teamMembers)
    .innerJoin(businessProfiles, eq(businessProfiles.id, teamMembers.businessProfileId))
    .innerJoin(teamInvitations, eq(teamInvitations.id, teamMembers.invitationId))
    .leftJoin(teamRoles, and(eq(teamRoles.id, teamMembers.roleId)))
    .where(eq(teamMembers.userId, userId))
    .limit(1);
  if (!row || row.ownerId === userId) return null;
  const tabs = (row.tabs ?? row.roleTabs ?? []).filter((tab) => !OWNER_ONLY_TABS.includes(tab));
  return { ownerId: row.ownerId, profileId: row.profileId, level: toLevel(row.role), tabs };
}

/** Per tab: the API areas it may change, and the extra ones it only reads. */
const TABS: Record<string, { write?: string[]; read?: string[] }> = {
  fleet: { write: ["fleet"], read: ["seat-templates"] },
  schedules: { write: ["schedules"], read: ["routes", "fleet", "drivers", "staff", "seat-templates", "terminals"] },
  bookings: { write: ["bus-bookings"], read: ["schedules", "routes"] },
  departures: { write: ["departures", "bus-bookings"], read: ["schedules", "routes", "fleet", "drivers", "staff"] },
  scanning: { write: ["departures", "bus-bookings/*/board", "events/*/scan", "validations"], read: ["schedules", "routes", "events", "events/*"] },
  staff: { write: ["staff", "drivers"] },
  compliance: { write: ["compliance"] },
  routes: { write: ["routes"], read: ["terminals"] },
  seats: { write: ["seat-templates"] },
  terminals: { write: ["terminals"] },
  trips: { write: ["events", "events/**", "payments/paychangu"] },
  "trips/new": { write: ["events", "events/**", "payments/paychangu"] },
  events: { write: ["events", "events/**", "payments/paychangu"] },
  "events/new": { write: ["events", "events/**", "payments/paychangu"] },
  orders: { write: ["events/*/orders"], read: ["events", "events/*"] },
  reports: { read: ["events", "events/*", "events/*/report", "analytics"] },
  attendance: { read: ["events", "events/*", "events/*/report", "analytics"] },
  revenue: { write: ["finance/refunds"], read: ["finance/**", "analytics", "schedules", "bus-bookings"] },
  finance: { read: ["finance/**", "events"] },
  audit: { read: ["audit"] },
  maintenance: { write: ["maintenance"], read: ["fleet"] },
  analytics: { read: ["analytics"] },
  notifications: { write: ["notifications"] },
  parcels: {
    write: ["parcels", "parcels/**", "parcel-services", "parcel-services/**"],
    read: ["couriers", "parcel-services", "parcel-services/**"],
  },
  dispatch: { write: ["couriers", "assignments", "assignments/**", "drivers"] },
  sell: { write: ["pos/**", "parcels", "parcel-services", "parcel-services/**"] },
  transactions: { read: ["pos/**"] },
  reconciliation: { read: ["pos/**", "finance/reconciliation"] },
};

/** Not business data: open to any signed-in account. */
const OPEN = /^(auth|business-types|countries|catalog|checkout|health|bookings|team\/invitations\/[^/]+)(\/|$)|^payments\/paychangu\/(webhook|config)$|\/(poster|photo|image)$/;

const matches = (pattern: string, path: string) =>
  new RegExp(`^${pattern.replace(/\*\*|\*/g, (m) => (m === "**" ? ".+" : "[^/]+"))}$`).test(path);

/** Deny by default: anything not listed for one of the member's tabs is refused. */
export function memberMay(access: MemberAccess, method: string, pathname: string): boolean {
  const path = pathname.replace(/^\/api\//, "").replace(/\/$/, "");
  const reading = method === "GET" || method === "HEAD";
  if (OPEN.test(path)) return true;
  if (path === "kyb") return reading;
  // Viewers only look, except for marking their alerts. Only admins delete.
  if (!reading && access.level === "viewer" && path !== "notifications") return false;
  if (method === "DELETE" && access.level !== "admin") return false;
  return access.tabs.some((tab) => {
    const rule = TABS[tab];
    if (!rule) return false;
    const areas = reading ? [...(rule.write ?? []), ...(rule.read ?? [])] : (rule.write ?? []);
    return areas.some((pattern) => matches(pattern, path));
  });
}
