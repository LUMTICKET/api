import {
  relations } from "drizzle-orm";
import {
  pgTable,
  uniqueIndex,
  index,
  check,
  serial,
  varchar,
  timestamp,
  text,
  integer,
  boolean,
  jsonb,
  numeric,
  date,
  unique,
  foreignKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/* ── Business types (reference/lookup table, seeded by default) ── */
export const businessTypes = pgTable("business_types", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull().unique(),
  slug: varchar("slug", { length: 100 }).notNull().unique(),
  description: text("description"),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── existing users table ── */
export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: varchar("email", { length: 255 }).notNull().unique(),
  phone: varchar("phone", { length: 50 }).unique(),
  password: text("password"),
  name: varchar("name", { length: 255 }),
  country: varchar("country", { length: 2 }),
  /** Unique human-readable Business ID used as a login identifier. */
  businessId: varchar("business_id", { length: 32 }).unique(),
  /** True once the account belongs to a business (owner or team member). */
  isInBusiness: boolean("is_in_business").default(false).notNull(),
  /**
   * Which business this account operates inside (owner profile or joined
   * team). The FK to business_profiles lives in SQL (migration 0007) rather
   * than in `references()` to keep drizzle's type inference from becoming
   * circular with business_profiles.user_id.
   */
  businessProfileId: integer("business_profile_id"),
  /** Two-factor authentication is enforced on password logins by default. */
  twoFactorEnabled: boolean("two_factor_enabled").default(true).notNull(),
  businessTypeId: integer("business_type_id").references(() => businessTypes.id, {
    onDelete: "set null",
  }),
  avatar: text("avatar"),
  googleId: varchar("google_id", { length: 255 }).unique(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── Platform administrators (separate from business users) ── */
export const adminLumticket = pgTable("admin_lumticket", {
  id: serial("id").primaryKey(),
  email: varchar("email", { length: 255 }).notNull().unique(),
  password: text("password"),
  name: varchar("name", { length: 255 }),
  roleId: integer("role_id").references(() => platformRoles.id, { onDelete: "set null" }),
  twoFactorEnabled: boolean("two_factor_enabled").default(false).notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── Two-factor login challenges (code sent to the account email) ── */
export const twoFactorChallenges = pgTable("two_factor_challenges", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  token: varchar("token", { length: 255 }).notNull().unique(),
  codeHash: varchar("code_hash", { length: 255 }).notNull(),
  channel: varchar("channel", { length: 20 }).notNull().default("email"),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  consumedAt: timestamp("consumed_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── Forgotten-password codes (6-digit OTP emailed to the account email) ── */
export const passwordResets = pgTable("password_resets", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  token: varchar("token", { length: 255 }).notNull().unique(),
  codeHash: varchar("code_hash", { length: 255 }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  /** Set once the emailed code was entered correctly; the password can then be changed. */
  verifiedAt: timestamp("verified_at", { mode: "date" }),
  consumedAt: timestamp("consumed_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── Ticket buyer email confirmation (a code sent to the address the buyer typed, before they can pay) ── */
export const emailVerifications = pgTable("email_verifications", {
  id: serial("id").primaryKey(),
  email: varchar("email", { length: 255 }).notNull(),
  token: varchar("token", { length: 255 }).notNull().unique(),
  codeHash: varchar("code_hash", { length: 255 }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  consumedAt: timestamp("consumed_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

export const sessions = pgTable("sessions", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  email: varchar("email", { length: 255 }).notNull(),
  sessionId: varchar("session_id", { length: 255 }).notNull().unique(),
  refreshTokenHash: varchar("refresh_token_hash", { length: 255 }).notNull(),
  userAgent: varchar("user_agent", { length: 255 }),
  ipAddress: varchar("ip_address", { length: 255 }),
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  refreshExpiresAt: timestamp("refresh_expires_at", { mode: "date" }).notNull(),
  revokedAt: timestamp("revoked_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── KYB / business profile table ── */
export const businessProfiles = pgTable("business_profiles", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" })
    .unique(),
  /** Selected during business registration (minimal first form). */
  businessTypeId: integer("business_type_id").references(
    () => businessTypes.id,
    { onDelete: "set null" }
  ),
  type: varchar("type", { length: 20 }).notNull().$type<"individual" | "company">(),
  businessName: varchar("business_name", { length: 255 }).notNull(),
  tradingName: varchar("trading_name", { length: 255 }),
  registrationNumber: varchar("registration_number", { length: 100 }),
  taxId: varchar("tax_id", { length: 100 }),
  // KYB detail fields are completed from the dashboard after the minimal
  // business registration, so they stay nullable on purpose.
  email: varchar("email", { length: 255 }),
  phone: varchar("phone", { length: 50 }),
  address: varchar("address", { length: 255 }),
  city: varchar("city", { length: 100 }),
  country: varchar("country", { length: 100 }),
  website: varchar("website", { length: 255 }),
  description: text("description"),
  category: varchar("category", { length: 100 }),
  isVerified: boolean("is_verified").default(false).notNull(),
  commissionRate: numeric("commission_rate", { precision: 5, scale: 2 }),
  /** Where ticket sales are paid out right after each purchase (set by the organiser). */
  payoutMethod: varchar("payout_method", { length: 10 }).$type<"tnm" | "airtel" | "bank">(),
  payoutAccountName: varchar("payout_account_name", { length: 255 }),
  /** Mobile money number (tnm/airtel) or bank account number (bank). */
  payoutAccountNumber: varchar("payout_account_number", { length: 50 }),
  /** PayChangu bank uuid (GET /direct-charge/banks), bank payouts only. */
  payoutBankUuid: varchar("payout_bank_uuid", { length: 100 }),
  accountStatus: varchar("account_status", { length: 20 })
    .notNull()
    .default("active")
    .$type<"active" | "suspended">(),
  executives: jsonb("executives").$type<Executive[]>().default([]),
  documents: jsonb("documents").$type<BusinessDoc[]>().default([]),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** Uploaded verification documents for a business profile (bytes kept as a data URL). */
export const businessDocuments = pgTable("business_documents", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  docType: varchar("doc_type", { length: 60 }).notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  fileName: varchar("file_name", { length: 255 }),
  mimeType: varchar("mime_type", { length: 100 }).notNull(),
  sizeBytes: integer("size_bytes").notNull().default(0),
  dataUrl: text("data_url").notNull(),
  status: varchar("status", { length: 20 }).notNull().default("pending")
    .$type<"pending" | "approved" | "rejected">(),
  uploadedAt: timestamp("uploaded_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const teamRoles = pgTable("team_roles", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 100 }).notNull(),
  description: text("description"),
  permissions: jsonb("permissions").$type<string[]>().default([]),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── NEW: Team invitations table ── */
export const teamInvitations = pgTable("team_invitations", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  email: varchar("email", { length: 255 }).notNull(),
  name: varchar("name", { length: 255 }).notNull(),
  role: varchar("role", { length: 50 }).notNull().$type<"admin" | "operator" | "viewer">(),
  roleId: integer("role_id").references(() => teamRoles.id, { onDelete: "set null" }),
  token: varchar("token", { length: 255 }).notNull().unique(),
  /** Dashboard tabs this person may open. Null on old invitations: the role's tabs apply. */
  tabs: jsonb("tabs").$type<string[]>(),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("pending")
    .$type<"pending" | "accepted" | "expired">(),
  invitedBy: integer("invited_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  acceptedAt: timestamp("accepted_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── NEW: Team members table (accepted invitations) ── */
export const teamMembers = pgTable("team_members", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  role: varchar("role", { length: 50 }).notNull().$type<"admin" | "operator" | "viewer">(),
  roleId: integer("role_id").references(() => teamRoles.id, { onDelete: "set null" }),
  invitationId: integer("invitation_id")
    .notNull()
    .references(() => teamInvitations.id, { onDelete: "cascade" })
    .unique(),
  joinedAt: timestamp("joined_at", { mode: "date" }).defaultNow().notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const auditLogs = pgTable("audit_logs", {
  id: serial("id").primaryKey(),
  actorUserId: integer("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  targetUserId: integer("target_user_id").references(() => users.id, { onDelete: "set null" }),
  businessProfileId: integer("business_profile_id").references(() => businessProfiles.id, { onDelete: "cascade" }),
  teamRoleId: integer("team_role_id").references(() => teamRoles.id, { onDelete: "set null" }),
  teamInvitationId: integer("team_invitation_id").references(() => teamInvitations.id, { onDelete: "set null" }),
  action: varchar("action", { length: 80 }).notNull(),
  resourceType: varchar("resource_type", { length: 50 }).notNull(),
  resourceId: integer("resource_id"),
  details: jsonb("details").default({}),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

export const payments = pgTable("payments", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  provider: varchar("provider", { length: 50 }).notNull().default("paychangu"),
  method: varchar("method", { length: 30 }).notNull().$type<"card" | "tnm" | "airtel">(),
  amount: integer("amount").notNull(),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("pending")
    .$type<"pending" | "succeeded" | "failed">(),
  reference: varchar("reference", { length: 100 }).notNull().unique(),
  metadata: jsonb("metadata").default({}),
  paidAt: timestamp("paid_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** One row per ticket purchase: what Lumticket kept and what the organiser was sent. */
export const payouts = pgTable("payouts", {
  id: serial("id").primaryKey(),
  paymentId: integer("payment_id")
    .notNull()
    .unique()
    .references(() => payments.id, { onDelete: "restrict" }),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  eventId: integer("event_id"),
  tier: varchar("tier", { length: 10 }).notNull().$type<"small" | "standard" | "premium">(),
  grossAmount: integer("gross_amount").notNull(),
  commissionRate: numeric("commission_rate", { precision: 5, scale: 2 }).notNull(),
  commissionAmount: integer("commission_amount").notNull(),
  netAmount: integer("net_amount").notNull(),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  /** needs-details: organiser has no payout account yet; sending: in flight; sent: accepted by PayChangu. */
  status: varchar("status", { length: 20 })
    .notNull()
    .default("pending")
    .$type<"pending" | "needs-details" | "sending" | "sent" | "paid" | "failed">(),
  /** Unique id sent to PayChangu, so a retry can never pay the organiser twice. */
  chargeId: varchar("charge_id", { length: 100 }).notNull().unique(),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  sentAt: timestamp("sent_at", { mode: "date" }),
  /** When the organiser was emailed that this payout was sent / that payout details are missing. */
  paidEmailAt: timestamp("paid_email_at", { mode: "date" }),
  detailsEmailAt: timestamp("details_email_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const events = pgTable("events", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  createdBy: integer("created_by")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  // Null only for drafts (no publishing fee paid yet); set when the event is published.
  paymentId: integer("payment_id")
    .unique()
    .references(() => payments.id, { onDelete: "restrict" }),
  title: varchar("title", { length: 255 }).notNull(),
  subtitle: varchar("subtitle", { length: 500 }),
  category: varchar("category", { length: 30 })
    .notNull()
    .default("event")
    .$type<"event" | "bus" | "flight" | "tourism">(),
  organizer: varchar("organizer", { length: 255 }),
  description: text("description"),
  location: varchar("location", { length: 255 }).notNull(),
  venue: varchar("venue", { length: 255 }),
  city: varchar("city", { length: 100 }),
  countryCode: varchar("country_code", { length: 2 }),
  startsAt: timestamp("starts_at", { mode: "date" }).notNull(),
  endsAt: timestamp("ends_at", { mode: "date" }),
  image: text("image"),
  tags: jsonb("tags").$type<string[]>().default([]),
  maxPerUser: integer("max_per_user").notNull().default(5),
  /** Decides Lumticket's commission: small 5%, standard 7%, premium 8%. Set by the server at publish. */
  tier: varchar("tier", { length: 10 }).notNull().default("standard").$type<"small" | "standard" | "premium">(),
  status: varchar("status", { length: 20 }).notNull().default("published").$type<"draft" | "published" | "paused" | "cancelled">(),
  /** Paused = sales stopped temporarily; the event is not on sale and not in the catalog. */
  salesPaused: boolean("sales_paused").default(false).notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const ticketTypes = pgTable("ticket_types", {
  id: serial("id").primaryKey(),
  eventId: integer("event_id")
    .notNull()
    .references(() => events.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 100 }).notNull(),
  price: integer("price").notNull(),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  perks: jsonb("perks").$type<string[]>().default([]),
  capacity: integer("capacity").notNull(),
  remaining: integer("remaining").notNull(),
  description: text("description"),
  salesOpensAt: timestamp("sales_opens_at", { mode: "date" }),
  salesClosesAt: timestamp("sales_closes_at", { mode: "date" }),
  maxPerPurchase: integer("max_per_purchase"),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── Relations ── */
export const usersRelations = relations(users, ({ one, many }) => ({
  businessProfile: one(businessProfiles, {
    fields: [users.id],
    references: [businessProfiles.userId],
  }),
  businessType: one(businessTypes, {
    fields: [users.businessTypeId],
    references: [businessTypes.id],
  }),
  activeBusiness: one(businessProfiles, {
    fields: [users.businessProfileId],
    references: [businessProfiles.id],
    relationName: "activeBusiness",
  }),
  teamMemberships: many(teamMembers),
  sentInvitations: many(teamInvitations, {
    relationName: "sentInvitations",
  }),
  rolesCreated: many(teamRoles),
  auditLogs: many(auditLogs),
  payments: many(payments),
  eventsCreated: many(events),
}));

export const businessTypesRelations = relations(businessTypes, ({ many }) => ({
  users: many(users),
}));

export const teamRolesRelations = relations(teamRoles, ({ one, many }) => ({
  businessProfile: one(businessProfiles, {
    fields: [teamRoles.businessProfileId],
    references: [businessProfiles.id],
  }),
  createdByUser: one(users, {
    fields: [teamRoles.createdBy],
    references: [users.id],
  }),
  invitations: many(teamInvitations),
  members: many(teamMembers),
  auditLogs: many(auditLogs),
}));

export const businessProfilesRelations = relations(businessProfiles, ({ one, many }) => ({
  user: one(users, {
    fields: [businessProfiles.userId],
    references: [users.id],
  }),
  businessType: one(businessTypes, {
    fields: [businessProfiles.businessTypeId],
    references: [businessTypes.id],
  }),
  members: many(users, { relationName: "activeBusiness" }),
  teamMembers: many(teamMembers),
  invitations: many(teamInvitations),
  payments: many(payments),
  events: many(events),
}));

export const paymentsRelations = relations(payments, ({ one }) => ({
  businessProfile: one(businessProfiles, {
    fields: [payments.businessProfileId],
    references: [businessProfiles.id],
  }),
  user: one(users, { fields: [payments.userId], references: [users.id] }),
}));

export const eventsRelations = relations(events, ({ one, many }) => ({
  businessProfile: one(businessProfiles, {
    fields: [events.businessProfileId],
    references: [businessProfiles.id],
  }),
  creator: one(users, { fields: [events.createdBy], references: [users.id] }),
  payment: one(payments, { fields: [events.paymentId], references: [payments.id] }),
  ticketTypes: many(ticketTypes),
}));

export const ticketTypesRelations = relations(ticketTypes, ({ one }) => ({
  event: one(events, { fields: [ticketTypes.eventId], references: [events.id] }),
}));

export const teamInvitationsRelations = relations(teamInvitations, ({ one }) => ({
  businessProfile: one(businessProfiles, {
    fields: [teamInvitations.businessProfileId],
    references: [businessProfiles.id],
  }),
  invitedBy: one(users, {
    fields: [teamInvitations.invitedBy],
    references: [users.id],
    relationName: "sentInvitations",
  }),
  createdByUser: one(users, {
    fields: [teamInvitations.createdBy],
    references: [users.id],
  }),
  role: one(teamRoles, {
    fields: [teamInvitations.roleId],
    references: [teamRoles.id],
  }),
  acceptedBy: one(teamMembers, {
    fields: [teamInvitations.id],
    references: [teamMembers.invitationId],
  }),
}));

export const teamMembersRelations = relations(teamMembers, ({ one }) => ({
  businessProfile: one(businessProfiles, {
    fields: [teamMembers.businessProfileId],
    references: [businessProfiles.id],
  }),
  user: one(users, {
    fields: [teamMembers.userId],
    references: [users.id],
  }),
  role: one(teamRoles, {
    fields: [teamMembers.roleId],
    references: [teamRoles.id],
  }),
  invitation: one(teamInvitations, {
    fields: [teamMembers.invitationId],
    references: [teamInvitations.id],
  }),
}));

export const auditLogsRelations = relations(auditLogs, ({ one }) => ({
  actor: one(users, {
    fields: [auditLogs.actorUserId],
    references: [users.id],
  }),
  targetUser: one(users, {
    fields: [auditLogs.targetUserId],
    references: [users.id],
  }),
  businessProfile: one(businessProfiles, {
    fields: [auditLogs.businessProfileId],
    references: [businessProfiles.id],
  }),
  teamRole: one(teamRoles, {
    fields: [auditLogs.teamRoleId],
    references: [teamRoles.id],
  }),
  invitation: one(teamInvitations, {
    fields: [auditLogs.teamInvitationId],
    references: [teamInvitations.id],
  }),
}));

/* ── Types ── */
export type BusinessType = typeof businessTypes.$inferSelect;
export type NewBusinessType = typeof businessTypes.$inferInsert;
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type PasswordReset = typeof passwordResets.$inferSelect;
export type EmailVerification = typeof emailVerifications.$inferSelect;
export type TwoFactorChallenge = typeof twoFactorChallenges.$inferSelect;
export type NewTwoFactorChallenge = typeof twoFactorChallenges.$inferInsert;
export type BusinessProfile = typeof businessProfiles.$inferSelect;
export type NewBusinessProfile = typeof businessProfiles.$inferInsert;
export type TeamRoleRecord = typeof teamRoles.$inferSelect;
export type NewTeamRoleRecord = typeof teamRoles.$inferInsert;
export type AuditLog = typeof auditLogs.$inferSelect;
export type NewAuditLog = typeof auditLogs.$inferInsert;
export type TeamInvitation = typeof teamInvitations.$inferSelect;
export type NewTeamInvitation = typeof teamInvitations.$inferInsert;
export type TeamMember = typeof teamMembers.$inferSelect;
export type NewTeamMember = typeof teamMembers.$inferInsert;
export type Payout = typeof payouts.$inferSelect;
export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;
export type Event = typeof events.$inferSelect;
export type NewEvent = typeof events.$inferInsert;
export type TicketType = typeof ticketTypes.$inferSelect;
export type NewTicketType = typeof ticketTypes.$inferInsert;

/** One scannable QR ticket inside an event order (order = booking; tickets are the instances). */
export const eventTicketInstances = pgTable("event_ticket_instances", {
  id: serial("id").primaryKey(),
  bookingId: integer("booking_id")
    .notNull()
    .references(() => bookings.id, { onDelete: "cascade" }),
  reference: varchar("reference", { length: 64 }).notNull().unique(),
  status: varchar("status", { length: 20 }).notNull().default("valid").$type<"valid" | "checked-in" | "cancelled">(),
  checkedInAt: timestamp("checked_in_at", { mode: "date", withTimezone: true }),
  scannedBy: integer("scanned_by").references(() => users.id, { onDelete: "set null" }),
  entrance: varchar("entrance", { length: 100 }),
  createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
});
export type EventTicketInstance = typeof eventTicketInstances.$inferSelect;

export interface Executive {
  id: string;
  fullName: string;
  role: string;
  email: string;
  phone: string;
  nationalIdNumber: string;
}

export interface BusinessDoc {
  id: string;
  type: DocType;
  title: string;
  status: "pending" | "approved" | "rejected";
  uploadedAt: string;
}

export type DocType =
  | "registration_certificate"
  | "tax_clearance"
  | "business_license"
  | "national_id"
  | "other";

export type TeamRole = "admin" | "operator" | "viewer";

/* ════════════════════════════════════════════════════════════════
   Operational tables (catalog, bookings, fleet, field ops, finance,
   platform admin) — see "Database Requirements" spec / API.md
   ════════════════════════════════════════════════════════════════ */

/* ── §1.1 Countries (public catalog) ── */
export const countries = pgTable("countries", {
  code: varchar("code", { length: 2 }).primaryKey(),
  name: text("name").notNull(),
  currency: varchar("currency", { length: 3 }).notNull(),
  flag: varchar("flag", { length: 8 }),
  live: boolean("live").default(false).notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** Stops on a route, with the fare from the origin and pickup / drop-off flags. */
export interface RouteStopJson {
  name: string;
  arrivalOffsetMinutes: number;
  fareFromOrigin: number;
  pickup: boolean;
  dropOff: boolean;
}

/* ── §1.2 Bus routes (public catalog + operator routes) ── */
export const busRoutes = pgTable("bus_routes", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }),
  origin: varchar("origin", { length: 255 }).notNull(),
  destination: varchar("destination", { length: 255 }).notNull(),
  duration: varchar("duration", { length: 50 }),
  durationMinutes: integer("duration_minutes").default(0).notNull(),
  departureTime: varchar("departure_time", { length: 5 }).default("07:00").notNull(),
  operatingDays: jsonb("operating_days").$type<string[]>().default([]),
  stops: jsonb("stops").$type<RouteStopJson[]>().default([]),
  fromPrice: integer("from_price"),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  departuresPerDay: integer("departures_per_day").default(1).notNull(),
  rating: numeric("rating", { precision: 2, scale: 1 }),
  isPublished: boolean("is_published").default(true).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── §2.1 Unified customer bookings (read model over bus/event/parcel) ── */
export const bookings = pgTable("bookings", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  kind: varchar("kind", { length: 20 })
    .notNull()
    .$type<"bus" | "event" | "parcel" | "flight">(),
  reference: varchar("reference", { length: 64 }).notNull().unique(),
  title: text("title").notNull(),
  detail: text("detail"),
  scheduledFor: timestamp("scheduled_for", { mode: "date", withTimezone: true }).notNull(),
  amount: integer("amount").notNull().default(0),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  /** Set for tickets bought through /api/checkout/tickets: one booking per succeeded payment. */
  paymentId: integer("payment_id").unique(),
  ticketTypeId: integer("ticket_type_id"),
  quantity: integer("quantity").notNull().default(1),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("upcoming")
    .$type<"upcoming" | "completed" | "in-transit" | "delivered" | "cancelled">(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** One passenger on a bus booking, with the seat and the boarding ticket code. */
export interface BusPassengerJson {
  id: number;
  name: string;
  phone?: string | null;
  seatNumber: string;
  ticketCode: string;
  boardedAt?: string | null;
}

/* ── §2.2 Operator-side bus bookings ── */
export const busBookings = pgTable("bus_bookings", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  reference: varchar("reference", { length: 64 }).notNull().unique(),
  customerName: varchar("customer_name", { length: 255 }).notNull(),
  scheduleId: integer("schedule_id").references(() => schedules.id, { onDelete: "set null" }),
  seats: jsonb("seats").$type<string[]>().default([]),
  amount: integer("amount").notNull().default(0),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  channel: varchar("channel", { length: 20 })
    .notNull()
    .default("online")
    .$type<"online" | "pos" | "counter" | "phone" | "agent">(),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("confirmed")
    .$type<"pending" | "confirmed" | "checked-in" | "completed" | "expired" | "cancelled">(),
  paymentStatus: varchar("payment_status", { length: 20 })
    .notNull()
    .default("paid")
    .$type<"unpaid" | "pending" | "paid" | "refunded" | "failed">(),
  paymentMethod: varchar("payment_method", { length: 30 }),
  contactPhone: varchar("contact_phone", { length: 50 }),
  passengers: jsonb("passengers").$type<BusPassengerJson[]>().default([]),
  holdExpiresAt: timestamp("hold_expires_at", { mode: "date", withTimezone: true }),
  refundAmount: integer("refund_amount").default(0).notNull(),
  notes: text("notes"),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── Parcel courier services + shipments ── */
export type ParcelServiceStatus =
  | "draft"
  | "pending_payment"
  | "ready_to_publish"
  | "published"
  | "paused"
  | "rejected"
  | "expired"
  | "archived";
export type ParcelPricingModel = "base_per_kg" | "flat" | "distance";
export type ParcelBranch = {
  name: string;
  address: string;
  city?: string | null;
  phone?: string | null;
  hours?: string | null;
};
export type ParcelPricingBreakdown = {
  base: number;
  weight: number;
  distance: number;
  pickup: number;
  handling: number;
  insurance: number;
  total: number;
  currency: string;
  billableWeightKg?: number;
  distanceKm?: number;
};
export type ParcelProofOfDelivery = {
  receivedBy?: string | null;
  note?: string | null;
  deliveredAt?: string | null;
};
export type ParcelShipmentStatus =
  | "registered"
  | "picked-up"
  | "in-transit"
  | "at-branch"
  | "out-for-delivery"
  | "delivered"
  | "delivery-failed"
  | "failed"
  | "cancelled"
  | "returned";

/** A courier service/listing. Drafts stay private until a platform publishing fee is claimed. */
export const parcelServices = pgTable(
  "parcel_services",
  {
    id: serial("id").primaryKey(),
    businessProfileId: integer("business_profile_id")
      .notNull()
      .references(() => businessProfiles.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 160 }).notNull(),
    description: text("description").notNull(),
    originCoverage: jsonb("origin_coverage").$type<string[]>().notNull().default([]),
    destinationCoverage: jsonb("destination_coverage").$type<string[]>().notNull().default([]),
    acceptedParcelCategories: jsonb("accepted_parcel_categories").$type<string[]>().notNull().default([]),
    prohibitedItemsPolicy: text("prohibited_items_policy").notNull(),
    pricingModel: varchar("pricing_model", { length: 30 })
      .notNull()
      .default("base_per_kg")
      .$type<ParcelPricingModel>(),
    baseFee: integer("base_fee").notNull().default(0),
    perKgFee: integer("per_kg_fee").notNull().default(0),
    perKmFee: integer("per_km_fee").notNull().default(0),
    pickupSurcharge: integer("pickup_surcharge").notNull().default(0),
    handlingFee: integer("handling_fee").notNull().default(0),
    insuranceRatePercent: numeric("insurance_rate_percent", { precision: 5, scale: 2 }).notNull().default("0"),
    currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
    minimumWeightKg: numeric("minimum_weight_kg", { precision: 8, scale: 2 }).notNull(),
    maximumWeightKg: numeric("maximum_weight_kg", { precision: 8, scale: 2 }).notNull(),
    expectedDeliveryMinDays: integer("expected_delivery_min_days").notNull(),
    expectedDeliveryMaxDays: integer("expected_delivery_max_days").notNull(),
    operatingDays: jsonb("operating_days").$type<string[]>().notNull().default([]),
    branches: jsonb("branches").$type<ParcelBranch[]>().notNull().default([]),
    contactName: varchar("contact_name", { length: 160 }).notNull(),
    contactPhone: varchar("contact_phone", { length: 50 }).notNull(),
    cancellationPolicy: text("cancellation_policy").notNull(),
    failedDeliveryPolicy: text("failed_delivery_policy").notNull(),
    refundPolicy: text("refund_policy").notNull(),
    maxLengthCm: integer("max_length_cm"),
    maxWidthCm: integer("max_width_cm"),
    maxHeightCm: integer("max_height_cm"),
    declaredValueLimit: integer("declared_value_limit"),
    pickupEnabled: boolean("pickup_enabled").notNull().default(false),
    localDelivery: boolean("local_delivery").notNull().default(false),
    dailyCapacity: integer("daily_capacity"),
    image: text("image"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    status: varchar("status", { length: 30 })
      .notNull()
      .default("draft")
      .$type<ParcelServiceStatus>(),
    publishingPaymentId: integer("publishing_payment_id").references(() => payments.id, { onDelete: "set null" }),
    publishedAt: timestamp("published_at", { mode: "date" }),
    pausedAt: timestamp("paused_at", { mode: "date" }),
    archivedAt: timestamp("archived_at", { mode: "date" }),
    rejectedReason: text("rejected_reason"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("parcel_services_publishing_payment_idx").on(table.publishingPaymentId),
    index("parcel_services_profile_status_idx").on(table.businessProfileId, table.status, table.createdAt),
    index("parcel_services_public_idx").on(table.status, table.publishedAt),
    check("parcel_services_status_check", sql`${table.status} IN ('draft', 'pending_payment', 'ready_to_publish', 'published', 'paused', 'rejected', 'expired', 'archived')`),
    check("parcel_services_pricing_model_check", sql`${table.pricingModel} IN ('base_per_kg', 'flat', 'distance')`),
    check("parcel_services_base_fee_check", sql`${table.baseFee} >= 0`),
    check("parcel_services_per_kg_fee_check", sql`${table.perKgFee} >= 0`),
    check("parcel_services_per_km_fee_check", sql`${table.perKmFee} >= 0`),
    check("parcel_services_pickup_surcharge_check", sql`${table.pickupSurcharge} >= 0`),
    check("parcel_services_handling_fee_check", sql`${table.handlingFee} >= 0`),
    check("parcel_services_insurance_rate_check", sql`${table.insuranceRatePercent} >= 0 AND ${table.insuranceRatePercent} <= 100`),
    check("parcel_services_weight_bounds_check", sql`${table.minimumWeightKg} > 0 AND ${table.minimumWeightKg} <= ${table.maximumWeightKg}`),
    check("parcel_services_delivery_days_check", sql`${table.expectedDeliveryMinDays} >= 0 AND ${table.expectedDeliveryMinDays} <= ${table.expectedDeliveryMaxDays}`),
    check(
      "parcel_services_limits_check",
      sql`(${table.maxLengthCm} IS NULL OR ${table.maxLengthCm} > 0) AND (${table.maxWidthCm} IS NULL OR ${table.maxWidthCm} > 0) AND (${table.maxHeightCm} IS NULL OR ${table.maxHeightCm} > 0) AND (${table.declaredValueLimit} IS NULL OR ${table.declaredValueLimit} >= 0) AND (${table.dailyCapacity} IS NULL OR ${table.dailyCapacity} > 0)`,
    ),
  ],
);

export const parcels = pgTable(
  "parcels",
  {
    id: serial("id").primaryKey(),
    businessProfileId: integer("business_profile_id")
      .notNull()
      .references(() => businessProfiles.id, { onDelete: "cascade" }),
    serviceId: integer("service_id").references(() => parcelServices.id, { onDelete: "set null" }),
    reference: varchar("reference", { length: 64 }).notNull().unique(),
    senderName: varchar("sender_name", { length: 255 }).notNull(),
    senderPhone: varchar("sender_phone", { length: 50 }),
    senderEmail: varchar("sender_email", { length: 255 }),
    recipientName: varchar("recipient_name", { length: 255 }).notNull(),
    recipientPhone: varchar("recipient_phone", { length: 50 }),
    recipientEmail: varchar("recipient_email", { length: 255 }),
    origin: varchar("origin", { length: 255 }).notNull(),
    destination: varchar("destination", { length: 255 }).notNull(),
    pickupAddress: text("pickup_address"),
    deliveryAddress: text("delivery_address"),
    category: varchar("category", { length: 50 }),
    itemDescription: text("item_description"),
    declaredValue: integer("declared_value").notNull().default(0),
    pricingBreakdown: jsonb("pricing_breakdown").$type<ParcelPricingBreakdown>(),
    pickupType: varchar("pickup_type", { length: 20 }).notNull().default("drop_off").$type<"drop_off" | "pickup">(),
    pickupDate: timestamp("pickup_date", { mode: "date", withTimezone: true }),
    pickupWindow: varchar("pickup_window", { length: 100 }),
    deliveryInstructions: text("delivery_instructions"),
    weightKg: numeric("weight_kg", { precision: 6, scale: 2 }),
    courierId: integer("courier_id"),
    status: varchar("status", { length: 30 })
      .notNull()
      .default("registered")
      .$type<ParcelShipmentStatus>(),
    amount: integer("amount").notNull().default(0),
    currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
    paymentId: integer("payment_id").references(() => payments.id, { onDelete: "set null" }),
    paymentStatus: varchar("payment_status", { length: 20 })
      .notNull()
      .default("unpaid")
      .$type<"unpaid" | "paid" | "refunded">(),
    commissionRate: numeric("commission_rate", { precision: 5, scale: 2 }),
    commissionAmount: integer("commission_amount").notNull().default(0),
    deliveryAttempts: integer("delivery_attempts").notNull().default(0),
    proofOfDelivery: jsonb("proof_of_delivery").$type<ParcelProofOfDelivery>(),
    deliveredAt: timestamp("delivered_at", { mode: "date", withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { mode: "date", withTimezone: true }),
    createdByUserId: integer("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("parcels_payment_idx").on(table.paymentId),
    index("parcels_profile_status_idx").on(table.businessProfileId, table.status, table.createdAt),
    index("parcels_service_idx").on(table.serviceId),
    check("parcels_amount_non_negative_check", sql`${table.amount} >= 0`),
    check("parcels_declared_value_non_negative_check", sql`${table.declaredValue} >= 0`),
    check("parcels_delivery_attempts_non_negative_check", sql`${table.deliveryAttempts} >= 0`),
  ],
);

export const parcelEvents = pgTable(
  "parcel_events",
  {
    id: serial("id").primaryKey(),
    parcelId: integer("parcel_id")
      .notNull()
      .references(() => parcels.id, { onDelete: "cascade" }),
    location: varchar("location", { length: 255 }),
    status: varchar("status", { length: 30 }).notNull().$type<ParcelShipmentStatus>(),
    note: text("note"),
    scannedBy: varchar("scanned_by", { length: 255 }),
    createdByUserId: integer("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    occurredAt: timestamp("occurred_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("parcel_events_parcel_idx").on(table.parcelId, table.occurredAt)],
);

export type ParcelService = typeof parcelServices.$inferSelect;
export type ParcelServiceInsert = typeof parcelServices.$inferInsert;

/* ── Flight operations (Phase 2): airports, aircraft, routes, dated flights, fares, bookings, check-in, boarding ── */
export type FlightListingStatus =
  | "draft"
  | "pending_payment"
  | "ready_to_publish"
  | "published"
  | "paused"
  | "rejected"
  | "expired"
  | "archived";
export type FlightOperationStatus =
  | "scheduled"
  | "delayed"
  | "cancelled"
  | "boarding"
  | "departed"
  | "arrived"
  | "completed";
export type FlightCabinClass = "economy" | "premium_economy" | "business" | "first";
export type FlightSeatJson = {
  seatNumber: string;
  row: number;
  column: string;
  cabinClass: FlightCabinClass;
  position?: "window" | "middle" | "aisle" | "none";
  exitRow?: boolean;
  extraLegroom?: boolean;
  blocked?: boolean;
};
export type FlightBookingStatus = "confirmed" | "cancelled" | "refunded" | "completed";
export type FlightPassengerStatus = "booked" | "checked_in" | "boarded" | "cancelled" | "refunded";

/** Airport directory. Shared seeded rows have no owner; operators own the airports they add. */
export const airports = pgTable("airports", {
  code: varchar("code", { length: 3 }).primaryKey(),
  businessProfileId: integer("business_profile_id").references(() => businessProfiles.id, { onDelete: "cascade" }),
  icao: varchar("icao", { length: 4 }),
  name: varchar("name", { length: 255 }).notNull(),
  city: varchar("city", { length: 120 }).notNull(),
  country: varchar("country", { length: 120 }).notNull(),
  timezone: varchar("timezone", { length: 64 }).notNull(),
  terminals: jsonb("terminals").$type<string[]>().notNull().default([]),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** An operator's aircraft with its versioned seat map. Capacity is derived from these seats. */
export const flightAircraft = pgTable(
  "flight_aircraft",
  {
    id: serial("id").primaryKey(),
    businessProfileId: integer("business_profile_id")
      .notNull()
      .references(() => businessProfiles.id, { onDelete: "cascade" }),
    registration: varchar("registration", { length: 30 }).notNull(),
    model: varchar("model", { length: 100 }),
    displayName: varchar("display_name", { length: 160 }),
    status: varchar("status", { length: 20 }).notNull().default("active").$type<"active" | "inactive">(),
    seats: jsonb("seats").$type<FlightSeatJson[]>().notNull().default([]),
    seatsVersion: integer("seats_version").notNull().default(1),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("flight_aircraft_profile_registration_idx").on(table.businessProfileId, table.registration),
    index("flight_aircraft_profile_idx").on(table.businessProfileId),
    check("flight_aircraft_status_check", sql`${table.status} IN ('active', 'inactive')`),
    check("flight_aircraft_seats_version_check", sql`${table.seatsVersion} >= 1`),
  ],
);

/** Reusable direct route between two airports. */
export const flightRoutes = pgTable(
  "flight_routes",
  {
    id: serial("id").primaryKey(),
    businessProfileId: integer("business_profile_id")
      .notNull()
      .references(() => businessProfiles.id, { onDelete: "cascade" }),
    routeCode: varchar("route_code", { length: 30 }),
    originCode: varchar("origin_code", { length: 3 })
      .notNull()
      .references(() => airports.code, { onDelete: "restrict" }),
    destinationCode: varchar("destination_code", { length: 3 })
      .notNull()
      .references(() => airports.code, { onDelete: "restrict" }),
    durationMinutes: integer("duration_minutes").notNull(),
    description: text("description"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    index("flight_routes_profile_idx").on(table.businessProfileId),
    index("flight_routes_airports_idx").on(table.originCode, table.destinationCode),
    check("flight_routes_airports_differ_check", sql`${table.originCode} <> ${table.destinationCode}`),
    check("flight_routes_duration_check", sql`${table.durationMinutes} > 0`),
  ],
);

/** One dated flight operation. Listing status controls publication; operation status controls the flight lifecycle. */
export const flightInstances = pgTable(
  "flight_instances",
  {
    id: serial("id").primaryKey(),
    businessProfileId: integer("business_profile_id")
      .notNull()
      .references(() => businessProfiles.id, { onDelete: "cascade" }),
    flightNumber: varchar("flight_number", { length: 20 }).notNull(),
    routeId: integer("route_id")
      .notNull()
      .references(() => flightRoutes.id, { onDelete: "restrict" }),
    aircraftId: integer("aircraft_id").references(() => flightAircraft.id, { onDelete: "set null" }),
    originCode: varchar("origin_code", { length: 3 })
      .notNull()
      .references(() => airports.code, { onDelete: "restrict" }),
    destinationCode: varchar("destination_code", { length: 3 })
      .notNull()
      .references(() => airports.code, { onDelete: "restrict" }),
    departureAt: timestamp("departure_at", { mode: "date", withTimezone: true }).notNull(),
    arrivalAt: timestamp("arrival_at", { mode: "date", withTimezone: true }).notNull(),
    bookingOpensAt: timestamp("booking_opens_at", { mode: "date", withTimezone: true }),
    bookingClosesAt: timestamp("booking_closes_at", { mode: "date", withTimezone: true }),
    checkinOpensAt: timestamp("checkin_opens_at", { mode: "date", withTimezone: true }),
    checkinClosesAt: timestamp("checkin_closes_at", { mode: "date", withTimezone: true }),
    boardingOpensAt: timestamp("boarding_opens_at", { mode: "date", withTimezone: true }),
    boardingClosesAt: timestamp("boarding_closes_at", { mode: "date", withTimezone: true }),
    status: varchar("status", { length: 30 })
      .notNull()
      .default("draft")
      .$type<FlightListingStatus>(),
    operationStatus: varchar("operation_status", { length: 20 })
      .notNull()
      .default("scheduled")
      .$type<FlightOperationStatus>(),
    delayMinutes: integer("delay_minutes").notNull().default(0),
    disruptionReason: text("disruption_reason"),
    image: text("image"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    publishingPaymentId: integer("publishing_payment_id").references(() => payments.id, { onDelete: "set null" }),
    publishedAt: timestamp("published_at", { mode: "date" }),
    pausedAt: timestamp("paused_at", { mode: "date" }),
    archivedAt: timestamp("archived_at", { mode: "date" }),
    cancelledAt: timestamp("cancelled_at", { mode: "date", withTimezone: true }),
    rejectedReason: text("rejected_reason"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("flight_instances_publishing_payment_idx").on(table.publishingPaymentId),
    uniqueIndex("flight_instances_number_departure_idx").on(table.businessProfileId, table.flightNumber, table.departureAt),
    index("flight_instances_profile_status_idx").on(table.businessProfileId, table.status, table.departureAt),
    index("flight_instances_search_idx").on(table.originCode, table.destinationCode, table.departureAt),
    index("flight_instances_public_idx").on(table.status, table.operationStatus, table.departureAt),
    check(
      "flight_instances_status_check",
      sql`${table.status} IN ('draft', 'pending_payment', 'ready_to_publish', 'published', 'paused', 'rejected', 'expired', 'archived')`,
    ),
    check(
      "flight_instances_operation_status_check",
      sql`${table.operationStatus} IN ('scheduled', 'delayed', 'cancelled', 'boarding', 'departed', 'arrived', 'completed')`,
    ),
    check("flight_instances_arrival_check", sql`${table.arrivalAt} > ${table.departureAt}`),
    check("flight_instances_delay_check", sql`${table.delayMinutes} >= 0`),
  ],
);

/** Cabin fare product for one flight. Price and inventory are server-authoritative. */
export const flightFares = pgTable(
  "flight_fares",
  {
    id: serial("id").primaryKey(),
    flightId: integer("flight_id")
      .notNull()
      .references(() => flightInstances.id, { onDelete: "cascade" }),
    cabinClass: varchar("cabin_class", { length: 30 }).notNull().$type<FlightCabinClass>(),
    fareName: varchar("fare_name", { length: 100 }).notNull(),
    fareBasis: varchar("fare_basis", { length: 30 }).notNull(),
    price: integer("price").notNull(),
    currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
    seatsAllocated: integer("seats_allocated").notNull(),
    checkedBaggageKg: integer("checked_baggage_kg").notNull().default(0),
    cabinBaggageKg: integer("cabin_baggage_kg").notNull().default(7),
    refundable: boolean("refundable").notNull().default(false),
    changeable: boolean("changeable").notNull().default(false),
    changeFee: integer("change_fee").notNull().default(0),
    seatSelection: boolean("seat_selection").notNull().default(true),
    salesOpenAt: timestamp("sales_open_at", { mode: "date", withTimezone: true }),
    salesCloseAt: timestamp("sales_close_at", { mode: "date", withTimezone: true }),
    maxPassengersPerBooking: integer("max_passengers_per_booking").notNull().default(9),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    index("flight_fares_flight_idx").on(table.flightId),
    check("flight_fares_price_check", sql`${table.price} > 0`),
    check("flight_fares_seats_check", sql`${table.seatsAllocated} > 0`),
    check("flight_fares_currency_check", sql`${table.currency} = 'MWK'`),
    check("flight_fares_passengers_check", sql`${table.maxPassengersPerBooking} >= 1 AND ${table.maxPassengersPerBooking} <= 20`),
    check("flight_fares_baggage_check", sql`${table.checkedBaggageKg} >= 0 AND ${table.cabinBaggageKg} >= 0 AND ${table.changeFee} >= 0`),
    check(
      "flight_fares_cabin_check",
      sql`${table.cabinClass} IN ('economy', 'premium_economy', 'business', 'first')`,
    ),
  ],
);

/** A paid customer booking for one flight and one fare (one payment-level commission event). */
export const flightBookings = pgTable(
  "flight_bookings",
  {
    id: serial("id").primaryKey(),
    businessProfileId: integer("business_profile_id")
      .notNull()
      .references(() => businessProfiles.id, { onDelete: "cascade" }),
    flightId: integer("flight_id")
      .notNull()
      .references(() => flightInstances.id, { onDelete: "restrict" }),
    fareId: integer("fare_id").references(() => flightFares.id, { onDelete: "set null" }),
    reference: varchar("reference", { length: 64 }).notNull().unique(),
    paymentId: integer("payment_id").references(() => payments.id, { onDelete: "set null" }),
    cabinClass: varchar("cabin_class", { length: 30 }).notNull().$type<FlightCabinClass>(),
    contactName: varchar("contact_name", { length: 255 }).notNull(),
    contactEmail: varchar("contact_email", { length: 255 }),
    contactPhone: varchar("contact_phone", { length: 50 }),
    passengerCount: integer("passenger_count").notNull().default(1),
    totalAmount: integer("total_amount").notNull().default(0),
    currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
    commissionRate: numeric("commission_rate", { precision: 5, scale: 2 }),
    commissionAmount: integer("commission_amount").notNull().default(0),
    status: varchar("status", { length: 20 }).notNull().default("confirmed").$type<FlightBookingStatus>(),
    createdByUserId: integer("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    bookedAt: timestamp("booked_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("flight_bookings_payment_idx").on(table.paymentId),
    index("flight_bookings_flight_idx").on(table.flightId, table.status),
    index("flight_bookings_profile_idx").on(table.businessProfileId, table.status, table.createdAt),
    check("flight_bookings_status_check", sql`${table.status} IN ('confirmed', 'cancelled', 'refunded', 'completed')`),
    check("flight_bookings_amount_check", sql`${table.totalAmount} >= 0`),
    check("flight_bookings_passengers_check", sql`${table.passengerCount} >= 1`),
  ],
);

/** Individual traveller on a flight booking, with e-ticket number, seat and boarding token. */
export const flightPassengers = pgTable(
  "flight_passengers",
  {
    id: serial("id").primaryKey(),
    bookingId: integer("booking_id")
      .notNull()
      .references(() => flightBookings.id, { onDelete: "cascade" }),
    flightId: integer("flight_id")
      .notNull()
      .references(() => flightInstances.id, { onDelete: "restrict" }),
    name: varchar("name", { length: 255 }).notNull(),
    passengerType: varchar("passenger_type", { length: 10 }).notNull().default("adult").$type<"adult" | "child" | "infant">(),
    documentType: varchar("document_type", { length: 30 }),
    documentNumber: varchar("document_number", { length: 60 }),
    seatNumber: varchar("seat_number", { length: 10 }),
    ticketNumber: varchar("ticket_number", { length: 64 }).notNull().unique(),
    boardingToken: varchar("boarding_token", { length: 64 }).notNull().unique(),
    status: varchar("status", { length: 20 }).notNull().default("booked").$type<FlightPassengerStatus>(),
    checkedInAt: timestamp("checked_in_at", { mode: "date", withTimezone: true }),
    checkedInByUserId: integer("checked_in_by_user_id").references(() => users.id, { onDelete: "set null" }),
    boardedAt: timestamp("boarded_at", { mode: "date", withTimezone: true }),
    boardedByUserId: integer("boarded_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("flight_passengers_seat_idx")
      .on(table.flightId, table.seatNumber)
      .where(sql`${table.seatNumber} IS NOT NULL`),
    index("flight_passengers_flight_idx").on(table.flightId, table.status),
    index("flight_passengers_booking_idx").on(table.bookingId),
    check(
      "flight_passengers_status_check",
      sql`${table.status} IN ('booked', 'checked_in', 'boarded', 'cancelled', 'refunded')`,
    ),
    check("flight_passengers_type_check", sql`${table.passengerType} IN ('adult', 'child', 'infant')`),
  ],
);

/** Immutable gate scan log: every attempt, valid or not. */
export const flightBoardingScans = pgTable(
  "flight_boarding_scans",
  {
    id: serial("id").primaryKey(),
    flightId: integer("flight_id")
      .notNull()
      .references(() => flightInstances.id, { onDelete: "cascade" }),
    passengerId: integer("passenger_id").references(() => flightPassengers.id, { onDelete: "set null" }),
    token: varchar("token", { length: 255 }),
    result: varchar("result", { length: 30 }).notNull(),
    staffUserId: integer("staff_user_id").references(() => users.id, { onDelete: "set null" }),
    device: varchar("device", { length: 100 }),
    scannedAt: timestamp("scanned_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("flight_boarding_scans_flight_idx").on(table.flightId, table.scannedAt)],
);

export type Airport = typeof airports.$inferSelect;
export type FlightAircraftRow = typeof flightAircraft.$inferSelect;
export type FlightRouteRow = typeof flightRoutes.$inferSelect;
export type FlightInstance = typeof flightInstances.$inferSelect;
export type FlightFare = typeof flightFares.$inferSelect;
export type FlightBooking = typeof flightBookings.$inferSelect;
export type FlightPassenger = typeof flightPassengers.$inferSelect;

/* ── §3 Bus operator operations ── */
export const vehicles = pgTable("vehicles", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  plate: varchar("plate", { length: 30 }).notNull(),
  type: varchar("type", { length: 100 }),
  make: varchar("make", { length: 100 }),
  model: varchar("model", { length: 100 }),
  year: integer("year"),
  capacity: integer("capacity").notNull().default(0),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("active")
    .$type<"active" | "maintenance" | "inactive">(),
  terminal: varchar("terminal", { length: 255 }),
  seatTemplateId: integer("seat_template_id"),
  insuranceExpiry: date("insurance_expiry"),
  roadworthyExpiry: date("roadworthy_expiry"),
  registrationExpiry: date("registration_expiry"),
  photoUrl: text("photo_url"),
  notes: text("notes"),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const drivers = pgTable("drivers", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  name: varchar("name", { length: 255 }).notNull(),
  phone: varchar("phone", { length: 50 }),
  role: varchar("role", { length: 20 }).notNull().default("driver").$type<"driver" | "conductor">(),
  licenceNumber: varchar("licence_number", { length: 100 }),
  licenceExpiry: date("licence_expiry"),
  terminal: varchar("terminal", { length: 255 }),
  notes: text("notes"),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("available")
    .$type<"available" | "on-trip" | "off-duty" | "suspended">(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const schedules = pgTable("schedules", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  routeId: integer("route_id")
    .notNull()
    .references(() => busRoutes.id, { onDelete: "cascade" }),
  vehicleId: integer("vehicle_id").references(() => vehicles.id, { onDelete: "set null" }),
  driverId: integer("driver_id").references(() => drivers.id, { onDelete: "set null" }),
  departureAt: timestamp("departure_at", { mode: "date", withTimezone: true }).notNull(),
  seatsTotal: integer("seats_total").notNull().default(0),
  seatsSold: integer("seats_sold").notNull().default(0),
  recurrence: varchar("recurrence", { length: 10 }).notNull().default("once").$type<"once" | "daily" | "weekly">(),
  operatingDays: jsonb("operating_days").$type<string[]>().default([]),
  durationMinutes: integer("duration_minutes").default(0).notNull(),
  price: integer("price").default(0).notNull(),
  seatTemplateId: integer("seat_template_id"),
  image: text("image"),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("scheduled")
    .$type<"draft" | "scheduled" | "boarding" | "published" | "departed" | "completed" | "cancelled">(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const driverAssignments = pgTable(
  "driver_assignments",
  {
    id: serial("id").primaryKey(),
    businessProfileId: integer("business_profile_id")
      .notNull()
      .references(() => businessProfiles.id, { onDelete: "cascade" }),
    driverId: integer("driver_id")
      .notNull()
      .references(() => drivers.id, { onDelete: "cascade" }),
    vehicleId: integer("vehicle_id").references(() => vehicles.id, { onDelete: "set null" }),
    scheduleId: integer("schedule_id").references(() => schedules.id, { onDelete: "set null" }),
    status: varchar("status", { length: 20 })
      .notNull()
      .default("upcoming")
      .$type<"upcoming" | "in-progress" | "completed">(),
    passengerCount: integer("passenger_count").notNull().default(0),
    parcelCount: integer("parcel_count").notNull().default(0),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    // Auto-generated inline-FK name (62 chars) exceeds Postgres's 63-char identifier limit.
    foreignKey({
      name: "driver_assignments_profile_fk",
      columns: [table.businessProfileId],
      foreignColumns: [businessProfiles.id],
    }).onDelete("cascade"),
  ],
);

/* ── §4 Field operations, scanning & POS ── */
export const scanEvents = pgTable("scan_events", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  code: varchar("code", { length: 255 }).notNull(),
  kind: varchar("kind", { length: 20 })
    .notNull()
    .$type<"ticket" | "parcel">(),
  result: varchar("result", { length: 20 })
    .notNull()
    .$type<"valid" | "invalid" | "duplicate">(),
  mode: varchar("mode", { length: 20 })
    .notNull()
    .default("auto")
    .$type<"auto" | "manual">(),
  scannedBy: integer("scanned_by").references(() => users.id, { onDelete: "set null" }),
  entrance: varchar("entrance", { length: 100 }),
  eventId: integer("event_id"),
  device: varchar("device", { length: 100 }),
  synced: boolean("synced").default(true).notNull(),
  occurredAt: timestamp("occurred_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
});

export const posTransactions = pgTable("pos_transactions", {
  id: serial("id").primaryKey(),
  /** The business that owns the POS. Null for an independent retailer channel. */
  agentProfileId: integer("agent_profile_id").references(() => businessProfiles.id, { onDelete: "cascade" }),
  /** The counter / retailer channel the sale belongs to (retail_channels.id). */
  channelId: integer("channel_id"),
  occurredAt: timestamp("occurred_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
  kind: varchar("kind", { length: 20 })
    .notNull()
    .$type<"bus-ticket" | "parcel" | "event-ticket">(),
  reference: varchar("reference", { length: 64 }),
  amount: integer("amount").notNull(),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  method: varchar("method", { length: 20 })
    .notNull()
    .default("cash")
    .$type<"cash" | "mobile-money">(),
});

export const tillSessions = pgTable("till_sessions", {
  id: serial("id").primaryKey(),
  /** The business that owns the POS. Null for an independent retailer channel. */
  agentProfileId: integer("agent_profile_id").references(() => businessProfiles.id, { onDelete: "cascade" }),
  /** The counter / retailer channel the till belongs to (retail_channels.id). */
  channelId: integer("channel_id"),
  openedAt: timestamp("opened_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
  closedAt: timestamp("closed_at", { mode: "date", withTimezone: true }),
  openingFloat: integer("opening_float").notNull().default(0),
  limitAmount: integer("limit_amount"),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  cashSales: integer("cash_sales"),
  mobileSales: integer("mobile_sales"),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── §5 Courier operations ── */
export const couriers = pgTable("couriers", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  name: varchar("name", { length: 255 }).notNull(),
  zone: varchar("zone", { length: 255 }),
  vehicle: varchar("vehicle", { length: 255 }),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("available")
    .$type<"available" | "on-route" | "off-duty">(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const complianceDocuments = pgTable(
  "compliance_documents",
  {
    id: serial("id").primaryKey(),
    businessProfileId: integer("business_profile_id")
      .notNull()
      .references(() => businessProfiles.id, { onDelete: "cascade" }),
    subject: varchar("subject", { length: 255 }).notNull(),
    kind: varchar("kind", { length: 255 }).notNull(),
    expiresAt: date("expires_at").notNull(),
    documentUrl: text("document_url"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    // Auto-generated inline-FK name (64 chars) exceeds Postgres's 63-char identifier limit.
    foreignKey({
      name: "compliance_documents_profile_fk",
      columns: [table.businessProfileId],
      foreignColumns: [businessProfiles.id],
    }).onDelete("cascade"),
  ],
);

/* ── §6 Finance & settlement ── */
export const settlements = pgTable("settlements", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  periodStart: date("period_start").notNull(),
  periodEnd: date("period_end").notNull(),
  grossAmount: integer("gross_amount").notNull().default(0),
  commissionAmount: integer("commission_amount").notNull().default(0),
  netAmount: integer("net_amount").notNull().default(0),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("pending")
    .$type<"pending" | "paid">(),
  paidAt: timestamp("paid_at", { mode: "date", withTimezone: true }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const commissionRules = pgTable("commission_rules", {
  id: serial("id").primaryKey(),
  service: varchar("service", { length: 20 })
    .notNull()
    .unique()
    .$type<"bus" | "events" | "parcels" | "agent" | "gateway">(),
  rate: numeric("rate", { precision: 4, scale: 2 }).notNull(),
  effectiveFrom: timestamp("effective_from", { mode: "date", withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

export const reconciliationFlags = pgTable("reconciliation_flags", {
  id: serial("id").primaryKey(),
  gatewayRef: varchar("gateway_ref", { length: 100 }).notNull().unique(),
  amount: integer("amount").notNull().default(0),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  issue: text("issue"),
  status: varchar("status", { length: 30 })
    .notNull()
    .default("needs-review")
    .$type<"auto-refunded" | "booking-completed" | "needs-review">(),
  detectedAt: timestamp("detected_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
});

/* ── §7 Platform administration ── */
export const kycReviews = pgTable("kyc_reviews", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" })
    .unique(),
  submittedAt: timestamp("submitted_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
  riskTier: varchar("risk_tier", { length: 10 })
    .notNull()
    .default("low")
    .$type<"low" | "medium" | "high">(),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("pending")
    .$type<"pending" | "approved" | "rejected" | "re-verification">(),
  reviewerId: integer("reviewer_id").references(() => users.id, { onDelete: "set null" }),
  /** Admin note saved with the decision (shown on the Provider verification screen). */
  note: text("note"),
  decidedAt: timestamp("decided_at", { mode: "date", withTimezone: true }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const permissions = pgTable("permissions", {
  id: serial("id").primaryKey(),
  key: varchar("key", { length: 64 }).notNull().unique(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

export const platformRoles = pgTable("platform_roles", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull().unique(),
  scope: varchar("scope", { length: 20 })
    .notNull()
    .default("platform")
    .$type<"platform" | "operator" | "field">(),
  /** Sidebar tabs this role may open. Null/empty means all tabs. */
  tabs: jsonb("tabs").$type<string[]>(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

export const platformRolePermissions = pgTable("platform_role_permissions", {
  id: serial("id").primaryKey(),
  roleId: integer("role_id")
    .notNull()
    .references(() => platformRoles.id, { onDelete: "cascade" }),
  permissionId: integer("permission_id")
    .notNull()
    .references(() => permissions.id, { onDelete: "cascade" }),
}, (table) => ({
  rolePermissionUnique: unique("platform_role_permissions_role_permission_unique").on(table.roleId, table.permissionId),
}));

export const userPlatformRoles = pgTable("user_platform_roles", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  roleId: integer("role_id")
    .notNull()
    .references(() => platformRoles.id, { onDelete: "cascade" }),
}, (table) => ({
  userRoleUnique: unique("user_platform_roles_user_role_unique").on(table.userId, table.roleId),
}));

export const platformAuditLog = pgTable("platform_audit_log", {
  id: serial("id").primaryKey(),
  actor: varchar("actor", { length: 255 }).notNull(),
  action: text("action").notNull(),
  target: text("target"),
  occurredAt: timestamp("occurred_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
});

export const supportCases = pgTable("support_cases", {
  id: serial("id").primaryKey(),
  reference: varchar("reference", { length: 64 }),
  customerName: varchar("customer_name", { length: 255 }).notNull(),
  subject: text("subject").notNull(),
  kind: varchar("kind", { length: 20 })
    .notNull()
    .default("bus")
    .$type<"bus" | "event" | "parcel">(),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("open")
    .$type<"open" | "waiting" | "resolved">(),
  openedAt: timestamp("opened_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── Operational-table relations (subset used by queries) ── */
export const busRoutesRelations = relations(busRoutes, ({ one }) => ({
  operator: one(businessProfiles, {
    fields: [busRoutes.businessProfileId],
    references: [businessProfiles.id],
  }),
}));

export const parcelsRelations = relations(parcels, ({ one, many }) => ({
  operator: one(businessProfiles, {
    fields: [parcels.businessProfileId],
    references: [businessProfiles.id],
  }),
  courier: one(couriers, {
    fields: [parcels.courierId],
    references: [couriers.id],
  }),
  events: many(parcelEvents),
}));

export const parcelEventsRelations = relations(parcelEvents, ({ one }) => ({
  parcel: one(parcels, {
    fields: [parcelEvents.parcelId],
    references: [parcels.id],
  }),
}));

export const schedulesRelations = relations(schedules, ({ one }) => ({
  route: one(busRoutes, {
    fields: [schedules.routeId],
    references: [busRoutes.id],
  }),
  vehicle: one(vehicles, {
    fields: [schedules.vehicleId],
    references: [vehicles.id],
  }),
  driver: one(drivers, {
    fields: [schedules.driverId],
    references: [drivers.id],
  }),
}));

/* ── Operational-table types ── */
export type Country = typeof countries.$inferSelect;
export type BusRoute = typeof busRoutes.$inferSelect;
export type NewBusRoute = typeof busRoutes.$inferInsert;
export type Booking = typeof bookings.$inferSelect;
export type NewBooking = typeof bookings.$inferInsert;
export type BusBooking = typeof busBookings.$inferSelect;
export type Parcel = typeof parcels.$inferSelect;
export type ParcelEvent = typeof parcelEvents.$inferSelect;
export type Vehicle = typeof vehicles.$inferSelect;
export type Driver = typeof drivers.$inferSelect;
export type Schedule = typeof schedules.$inferSelect;
export type DriverAssignment = typeof driverAssignments.$inferSelect;
export type ScanEvent = typeof scanEvents.$inferSelect;
export type PosTransaction = typeof posTransactions.$inferSelect;
export type TillSession = typeof tillSessions.$inferSelect;
export type Courier = typeof couriers.$inferSelect;
export type ComplianceDocument = typeof complianceDocuments.$inferSelect;
export type Settlement = typeof settlements.$inferSelect;
export type CommissionRule = typeof commissionRules.$inferSelect;
export type ReconciliationFlag = typeof reconciliationFlags.$inferSelect;
export type KycReview = typeof kycReviews.$inferSelect;
export type Permission = typeof permissions.$inferSelect;
export type PlatformRole = typeof platformRoles.$inferSelect;
export type PlatformAuditEntry = typeof platformAuditLog.$inferSelect;
export type SupportCase = typeof supportCases.$inferSelect;

/* ── Business merchant account (money for ticket sales goes here) ── */
export const businessPaymentSettings = pgTable("business_payment_settings", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .unique()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  /** PayChangu is the provider. The key below belongs to the business's own PayChangu account. */
  provider: varchar("provider", { length: 30 }).notNull().default("paychangu"),
  /** The business's own secret key, encrypted at rest (see lib/merchant.ts). Never returned to a client. */
  secretKeyEnc: text("secret_key_enc"),
  /** Optional webhook signing secret for the business's own PayChangu dashboard. */
  webhookSecretEnc: text("webhook_secret_enc"),
  /** What the account is called on the contract (for display and invoices). */
  accountName: varchar("account_name", { length: 255 }),
  /** Mobile money merchant number and operator, shown to buyers and used for invoices. */
  mobileMoneyNumber: varchar("mobile_money_number", { length: 50 }),
  mobileMoneyOperator: varchar("mobile_money_operator", { length: 10 }).$type<"tnm" | "airtel">(),
  /** pending: saved but not checked; active: PayChangu accepted the key; invalid: the key was rejected. */
  status: varchar("status", { length: 20 }).notNull().default("pending").$type<"pending" | "active" | "invalid">(),
  lastError: text("last_error"),
  verifiedAt: timestamp("verified_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── Platform commission invoices ── */
/** One commission invoice per business per billing period. Charges are added by every sale. */
export const commissionInvoices = pgTable("commission_invoices", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  invoiceNumber: varchar("invoice_number", { length: 60 }).notNull().unique(),
  periodStart: date("period_start").notNull(),
  periodEnd: date("period_end").notNull(),
  grossSales: integer("gross_sales").notNull().default(0),
  commissionRate: numeric("commission_rate", { precision: 5, scale: 2 }).notNull(),
  amount: integer("amount").notNull().default(0),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  /** open: sales are still being added; sent: emailed, waiting for payment; paid: settled to the platform. */
  status: varchar("status", { length: 20 }).notNull().default("open").$type<"open" | "sent" | "paid" | "void">(),
  dueAt: timestamp("due_at", { mode: "date" }),
  issuedAt: timestamp("issued_at", { mode: "date" }),
  paidAt: timestamp("paid_at", { mode: "date" }),
  /** The payment that settled this invoice (PayChangu push to the platform merchant account). */
  paymentId: integer("payment_id").references(() => payments.id, { onDelete: "set null" }),
  emailedAt: timestamp("emailed_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** One commission line per ticket sale that the business collected into its own merchant account. */
export const commissionCharges = pgTable("commission_charges", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  paymentId: integer("payment_id")
    .notNull()
    .unique()
    .references(() => payments.id, { onDelete: "cascade" }),
  invoiceId: integer("invoice_id").references(() => commissionInvoices.id, { onDelete: "set null" }),
  grossAmount: integer("gross_amount").notNull(),
  rate: numeric("rate", { precision: 5, scale: 2 }).notNull(),
  amount: integer("amount").notNull(),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  description: varchar("description", { length: 255 }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

export type BusinessPaymentSettings = typeof businessPaymentSettings.$inferSelect;
export type CommissionInvoice = typeof commissionInvoices.$inferSelect;
export type CommissionCharge = typeof commissionCharges.$inferSelect;

/* ── §7 Transport foundation: seat layouts, terminals, trip operations ── */

/** One seat in a reusable layout. `category` sets the ticket class. */
export interface SeatJson {
  id: string;
  number: string;
  row: number;
  column: number;
  category: "standard" | "premium" | "vip";
  available: boolean;
}

export const seatTemplates = pgTable("seat_templates", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }).notNull(),
  rows: integer("rows").notNull().default(0),
  columns: integer("columns").notNull().default(0),
  aisleAfter: integer("aisle_after").notNull().default(0),
  seats: jsonb("seats").$type<SeatJson[]>().default([]),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const terminals = pgTable("terminals", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }).notNull(),
  city: varchar("city", { length: 255 }).notNull(),
  address: varchar("address", { length: 255 }),
  phone: varchar("phone", { length: 50 }),
  status: varchar("status", { length: 20 }).notNull().default("active").$type<"active" | "inactive">(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export interface TripIncidentJson {
  kind: "delay" | "breakdown" | "accident" | "weather" | "other";
  minutes?: number;
  note: string;
  reportedAt?: string;
}

/** Live state of one departure: boarding, actual times, delay and incidents. */
export const tripOperations = pgTable("trip_operations", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  scheduleId: integer("schedule_id")
    .notNull()
    .unique()
    .references(() => schedules.id, { onDelete: "cascade" }),
  status: varchar("status", { length: 20 })
    .notNull()
    .default("scheduled")
    .$type<"scheduled" | "boarding" | "departed" | "arrived" | "cancelled">(),
  boardingOpenedAt: timestamp("boarding_opened_at", { mode: "date", withTimezone: true }),
  boardingClosedAt: timestamp("boarding_closed_at", { mode: "date", withTimezone: true }),
  actualDepartureAt: timestamp("actual_departure_at", { mode: "date", withTimezone: true }),
  actualArrivalAt: timestamp("actual_arrival_at", { mode: "date", withTimezone: true }),
  delayMinutes: integer("delay_minutes"),
  incidents: jsonb("incidents").$type<TripIncidentJson[]>().default([]),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const refunds = pgTable("refunds", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  bookingId: integer("booking_id").references(() => busBookings.id, { onDelete: "set null" }),
  reference: varchar("reference", { length: 64 }).notNull(),
  amount: integer("amount").notNull().default(0),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  status: varchar("status", { length: 20 }).notNull().default("pending").$type<"pending" | "paid" | "failed">(),
  reason: text("reason"),
  requestedAt: timestamp("requested_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
  paidAt: timestamp("paid_at", { mode: "date", withTimezone: true }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

/* ── §8 Intelligence: maintenance, notifications and business access roles ── */

export const maintenanceRecords = pgTable("maintenance_records", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  vehicleId: integer("vehicle_id")
    .notNull()
    .references(() => vehicles.id, { onDelete: "cascade" }),
  kind: varchar("kind", { length: 20 }).notNull().default("service").$type<"service" | "repair" | "fuel">(),
  odometer: integer("odometer"),
  cost: integer("cost").notNull().default(0),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  note: text("note"),
  performedAt: date("performed_at").notNull(),
  nextServiceAt: date("next_service_at"),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export const notifications = pgTable("notifications", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  kind: varchar("kind", { length: 40 }).notNull().default("general"),
  title: varchar("title", { length: 255 }).notNull(),
  body: text("body").notNull(),
  severity: varchar("severity", { length: 20 }).notNull().default("info").$type<"info" | "warning" | "critical">(),
  link: varchar("link", { length: 255 }),
  readAt: timestamp("read_at", { mode: "date", withTimezone: true }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  /** Identifies the condition behind a generated alert, so it is raised once. */
  dedupeKey: varchar("dedupe_key", { length: 255 }),
  /** Set when the owner deletes an alert, so it is not generated again. */
  dismissedAt: timestamp("dismissed_at", { mode: "date", withTimezone: true }),
}, (table) => [uniqueIndex("notifications_dedupe_idx").on(table.businessProfileId, table.dedupeKey)]);

/** A person in the business with one of the eight operating roles and its permissions. */
export const roleAssignments = pgTable("role_assignments", {
  id: serial("id").primaryKey(),
  businessProfileId: integer("business_profile_id")
    .notNull()
    .references(() => businessProfiles.id, { onDelete: "cascade" }),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  name: varchar("name", { length: 255 }).notNull(),
  email: varchar("email", { length: 255 }),
  role: varchar("role", { length: 30 })
    .notNull()
    .default("dispatcher")
    .$type<"owner" | "operations-manager" | "fleet-manager" | "accountant" | "dispatcher" | "driver" | "conductor" | "ticketing-agent">(),
  permissions: jsonb("permissions").$type<string[]>().default([]),
  status: varchar("status", { length: 20 }).notNull().default("active").$type<"active" | "invited" | "disabled">(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

export type SeatTemplate = typeof seatTemplates.$inferSelect;
export type Terminal = typeof terminals.$inferSelect;
export type TripOperation = typeof tripOperations.$inferSelect;
export type Refund = typeof refunds.$inferSelect;
export type MaintenanceRecord = typeof maintenanceRecords.$inferSelect;
export type BusinessNotification = typeof notifications.$inferSelect;
export type RoleAssignment = typeof roleAssignments.$inferSelect;

/** One ticket per seat on a bus booking. Kept here so a schema push never drops it. */
export const busTicketInstances = pgTable("bus_ticket_instances", {
  id: serial("id").primaryKey(),
  busBookingId: integer("bus_booking_id")
    .notNull()
    .references(() => busBookings.id, { onDelete: "cascade" }),
  reference: varchar("reference", { length: 64 }).notNull().unique("bus_ticket_instances_reference_key"),
  seat: varchar("seat", { length: 20 }).notNull(),
  status: varchar("status", { length: 20 }).notNull().default("valid"),
  createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
});

/* ════════════════════════════════════════════════════════════════
   Admin management tables (customers, gateways, retail channels,
   disputes, settings, platform invitations) — mirrors ensure-schema.ts
   ════════════════════════════════════════════════════════════════ */

/**
 * A ticket buyer / platform customer the admin team manages.
 * Customers can also create an account here (email code or Google) without
 * becoming a business user. Guest checkout keeps working without a row here
 * until the buyer creates an account or a booking links their email.
 */
export const customers = pgTable("customers", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  name: varchar("name", { length: 255 }).notNull(),
  phone: varchar("phone", { length: 50 }),
  email: varchar("email", { length: 255 }),
  country: varchar("country", { length: 100 }),
  status: varchar("status", { length: 20 }).notNull().default("active").$type<"active" | "suspended">(),
  /** Password credential for email sign-in. Guests get a temporary one by email. */
  passwordHash: text("password_hash"),
  /** True when the password is temporary (emailed to a guest) and should be changed. */
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  /** Google's stable account id (`sub`). */
  googleId: varchar("google_id", { length: 255 }).unique(),
  avatar: text("avatar"),
  /** Set when the customer proved control of their email by code or Google. */
  emailVerifiedAt: timestamp("email_verified_at", { mode: "date" }),
  lastLoginAt: timestamp("last_login_at", { mode: "date" }),
  /** email | google */
  provider: varchar("provider", { length: 20 }).notNull().default("email").$type<"email" | "google">(),
  /** Saved preferences from the customer Settings screen. */
  preferences: jsonb("preferences").$type<Record<string, unknown>>().default({}),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** Payment gateways the platform can use, and the countries they serve. */
export const paymentGateways = pgTable("payment_gateways", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull().unique(),
  /** Provider key stored on payments.provider (paychangu, ...). */
  provider: varchar("provider", { length: 50 }).notNull().default("paychangu"),
  countries: jsonb("countries").$type<string[]>().default([]),
  status: varchar("status", { length: 20 }).notNull().default("active").$type<"active" | "paused">(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** Retailers, agents and business counters that sell tickets at POS. */
export const retailChannels = pgTable("retail_channels", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  /** retailer: independent seller; agent: commission agent; counter: a company's own sales desk. */
  kind: varchar("kind", { length: 20 }).notNull().default("retailer").$type<"retailer" | "agent" | "counter">(),
  /** The company a counter belongs to (null for independent retailers). */
  businessProfileId: integer("business_profile_id").references(() => businessProfiles.id, { onDelete: "set null" }),
  location: varchar("location", { length: 255 }),
  city: varchar("city", { length: 100 }),
  phone: varchar("phone", { length: 50 }),
  status: varchar("status", { length: 20 }).notNull().default("active").$type<"active" | "pending" | "suspended">(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** Field agents: login accounts that operate a retail channel point as a POS counter. */
export const agents = pgTable("agents", {
  id: serial("id").primaryKey(),
  /** The login account of the agent (users.id). One account per agent. */
  userId: integer("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  /** The retail channel point / POS counter the agent operates (retail_channels.id). */
  channelId: integer("channel_id").references(() => retailChannels.id, { onDelete: "set null" }),
  name: varchar("name", { length: 255 }).notNull(),
  email: varchar("email", { length: 255 }).notNull(),
  phone: varchar("phone", { length: 50 }),
  /** Exact point location: address, landmark or map pin text. */
  location: varchar("location", { length: 500 }),
  city: varchar("city", { length: 100 }),
  status: varchar("status", { length: 20 }).notNull().default("active").$type<"active" | "suspended">(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** Money given to an agent (for the agent's mobile money number). Balance = funds minus agent sales. */
export const agentFunds = pgTable("agent_funds", {
  id: serial("id").primaryKey(),
  agentId: integer("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  amount: integer("amount").notNull(),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  note: text("note"),
  reference: varchar("reference", { length: 64 }).notNull().unique(),
  recordedBy: varchar("recorded_by", { length: 255 }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

/** Customer disputes escalated to the platform. */
export const disputes = pgTable("disputes", {
  id: serial("id").primaryKey(),
  reference: varchar("reference", { length: 64 }).notNull().unique(),
  customerName: varchar("customer_name", { length: 255 }).notNull(),
  businessProfileId: integer("business_profile_id").references(() => businessProfiles.id, { onDelete: "set null" }),
  bookingRef: varchar("booking_ref", { length: 64 }),
  subject: varchar("subject", { length: 255 }),
  amount: integer("amount").notNull().default(0),
  currency: varchar("currency", { length: 3 }).notNull().default("MWK"),
  status: varchar("status", { length: 20 }).notNull().default("open").$type<"open" | "resolved" | "rejected">(),
  note: text("note"),
  resolvedBy: integer("resolved_by").references(() => users.id, { onDelete: "set null" }),
  resolvedAt: timestamp("resolved_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** Single-row platform system settings (id = 1). */
export const platformSettings = pgTable("platform_settings", {
  id: integer("id").primaryKey().default(1),
  platformName: varchar("platform_name", { length: 255 }).notNull().default("Lumticket"),
  supportPhone: varchar("support_phone", { length: 50 }),
  supportEmail: varchar("support_email", { length: 255 }),
  defaultCommission: numeric("default_commission", { precision: 5, scale: 2 }).notNull().default("7.00"),
  requireProviderVerification: boolean("require_provider_verification").notNull().default(true),
  allowGuestCheckout: boolean("allow_guest_checkout").notNull().default(true),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
});

/** Pending platform-staff invitations ("Invite administrator"). */
export const platformInvitations = pgTable("platform_invitations", {
  id: serial("id").primaryKey(),
  email: varchar("email", { length: 255 }).notNull(),
  roleId: integer("role_id").references(() => platformRoles.id, { onDelete: "set null" }),
  token: varchar("token", { length: 255 }).notNull().unique(),
  status: varchar("status", { length: 20 }).notNull().default("pending").$type<"pending" | "accepted" | "expired">(),
  invitedBy: integer("invited_by").references(() => users.id, { onDelete: "set null" }),
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  acceptedAt: timestamp("accepted_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

export type Customer = typeof customers.$inferSelect;
export type PaymentGateway = typeof paymentGateways.$inferSelect;
export type RetailChannel = typeof retailChannels.$inferSelect;
export type Dispute = typeof disputes.$inferSelect;
export type PlatformSettings = typeof platformSettings.$inferSelect;
export type PlatformInvitation = typeof platformInvitations.$inferSelect;
