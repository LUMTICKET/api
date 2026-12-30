import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, kycReviews, users } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { ensureBusinessTypes, resolveBusinessType } from "@/lib/business-types";
import { hashPassword, isValidEmail } from "@/lib/auth";
import { parseId } from "@/lib/ownership";
import { providerStatusLabel, providerTypeLabel, serviceLabel } from "@/lib/admin-labels";

const statuses = ["active", "suspended"] as const;
const profileTypes = ["individual", "company"] as const;

function optionalText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text || null;
}

function parseCommission(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null || String(value).trim() === "") {
    return { ok: true, value: null };
  }
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) return { ok: false };
  return { ok: true, value: rate.toFixed(2) };
}

async function providerRecord(id: number) {
  const rows = await db.execute<{
    id: number;
    business_name: string;
    trading_name: string | null;
    type: string;
    email: string | null;
    phone: string | null;
    country: string | null;
    address: string | null;
    city: string | null;
    website: string | null;
    description: string | null;
    category: string | null;
    registration_number: string | null;
    tax_id: string | null;
    commission_rate: string | null;
    is_verified: boolean;
    account_status: string;
    created_at: string | Date;
    owner_name: string | null;
    owner_email: string | null;
    business_type_id: number | null;
    business_type_name: string | null;
  }>(sql`
    SELECT bp."id", bp."business_name", bp."trading_name", bp."type", bp."email", bp."phone",
      bp."country", bp."address", bp."city", bp."website", bp."description", bp."category",
      bp."registration_number", bp."tax_id", bp."commission_rate", bp."is_verified",
      bp."account_status", bp."created_at",
      u."name" AS owner_name, u."email" AS owner_email,
      COALESCE(bp."business_type_id", u."business_type_id") AS business_type_id,
      COALESCE(bt."name", wt."name") AS business_type_name
    FROM "business_profiles" bp
    LEFT JOIN "users" u ON u."id" = bp."user_id"
    LEFT JOIN "business_types" bt ON bt."id" = bp."business_type_id"
    LEFT JOIN "business_types" wt ON wt."id" = u."business_type_id"
    WHERE bp."id" = ${id}
    LIMIT 1
  `);
  return rows[0] ?? null;
}

function toProvider(row: NonNullable<Awaited<ReturnType<typeof providerRecord>>>) {
  return {
    id: row.id,
    businessName: row.business_name,
    tradingName: row.trading_name ?? "",
    ownerName: row.owner_name ?? "",
    ownerEmail: row.owner_email ?? "",
    type: providerTypeLabel(row.type),
    rawType: row.type,
    services: serviceLabel(row.business_type_name),
    businessTypeId: row.business_type_id,
    businessTypeName: row.business_type_name ?? "",
    email: row.email ?? "",
    phone: row.phone ?? "",
    country: row.country ?? "",
    address: row.address ?? "",
    city: row.city ?? "",
    website: row.website ?? "",
    description: row.description ?? "",
    category: row.category ?? "",
    registrationNumber: row.registration_number ?? "",
    taxId: row.tax_id ?? "",
    commissionRate: row.commission_rate === null ? null : Number(row.commission_rate),
    isVerified: row.is_verified,
    accountStatus: row.account_status,
    status: providerStatusLabel(row.is_verified, row.account_status),
    createdAt: row.created_at,
  };
}

/**
 * Provider management (admin Provider management screen).
 * GET    /api/admin/providers — business profiles with owner, type, service, commission and status.
 * POST   /api/admin/providers — creates the owner login and the business profile together.
 * PATCH  /api/admin/providers?id=<profileId> — edits profile details, commission, verification or status.
 * DELETE /api/admin/providers?id=<profileId> — deletes a business that has no financial history.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    await ensureBusinessTypes();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      business_name: string;
      trading_name: string | null;
      type: string;
      email: string | null;
      phone: string | null;
      country: string | null;
      address: string | null;
      city: string | null;
      website: string | null;
      description: string | null;
      category: string | null;
      registration_number: string | null;
      tax_id: string | null;
      commission_rate: string | null;
      is_verified: boolean;
      account_status: string;
      created_at: string | Date;
      owner_name: string | null;
      owner_email: string | null;
      business_type_id: number | null;
      business_type_name: string | null;
    }>(sql`
      SELECT bp."id", bp."business_name", bp."trading_name", bp."type", bp."email", bp."phone",
        bp."country", bp."address", bp."city", bp."website", bp."description", bp."category",
        bp."registration_number", bp."tax_id", bp."commission_rate", bp."is_verified",
        bp."account_status", bp."created_at",
        u."name" AS owner_name, u."email" AS owner_email,
        COALESCE(bp."business_type_id", u."business_type_id") AS business_type_id,
        COALESCE(bt."name", wt."name") AS business_type_name
      FROM "business_profiles" bp
      LEFT JOIN "users" u ON u."id" = bp."user_id"
      LEFT JOIN "business_types" bt ON bt."id" = bp."business_type_id"
      LEFT JOIN "business_types" wt ON wt."id" = u."business_type_id"
      ORDER BY bp."created_at" DESC
    `);

    return NextResponse.json({ providers: rows.map(toProvider) });
  } catch (err) {
    console.error("List providers error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    await ensureBusinessTypes();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const businessName = String(body.businessName ?? "").trim();
    if (!businessName) return NextResponse.json({ error: "businessName is required" }, { status: 400 });

    const ownerName = String(body.ownerName ?? "").trim();
    if (!ownerName) return NextResponse.json({ error: "ownerName is required" }, { status: 400 });

    const ownerEmail = String(body.ownerEmail ?? "").trim().toLowerCase();
    if (!isValidEmail(ownerEmail)) {
      return NextResponse.json({ error: "Enter a valid owner email address" }, { status: 400 });
    }
    const password = String(body.password ?? "");
    if (password.length < 8) {
      return NextResponse.json({ error: "password must be at least 8 characters" }, { status: 400 });
    }

    const type = body.type ?? "company";
    if (!profileTypes.includes(type)) {
      return NextResponse.json({ error: "type must be individual or company" }, { status: 400 });
    }

    const category = await resolveBusinessType(body.businessTypeId ?? body.businessType);
    if (!category) {
      return NextResponse.json({ error: "Choose a valid service category" }, { status: 400 });
    }

    const email = optionalText(body.email)?.toLowerCase() ?? ownerEmail;
    if (!isValidEmail(email)) {
      return NextResponse.json({ error: "Enter a valid business email address" }, { status: 400 });
    }

    const commission = parseCommission(body.commissionRate);
    if (!commission.ok) {
      return NextResponse.json({ error: "commissionRate must be between 0 and 100" }, { status: 400 });
    }

    const accountStatus = body.accountStatus ?? "active";
    if (!statuses.includes(accountStatus)) {
      return NextResponse.json({ error: "accountStatus must be active or suspended" }, { status: 400 });
    }

    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${ownerEmail}`)
      .limit(1);
    if (existing.length) {
      return NextResponse.json({ error: "A user account with this owner email already exists" }, { status: 409 });
    }

    const passwordHash = await hashPassword(password);
    const isVerified = Boolean(body.isVerified);
    const country = optionalText(body.country);

    const createdId = await db.transaction(async (tx) => {
      const [owner] = await tx
        .insert(users)
        .values({
          email: ownerEmail,
          password: passwordHash,
          name: ownerName,
          phone: optionalText(body.phone),
          country: country && country.length === 2 ? country.toUpperCase() : null,
          isInBusiness: true,
          businessTypeId: category.id,
        })
        .returning();

      const [profile] = await tx
        .insert(businessProfiles)
        .values({
          userId: owner.id,
          businessTypeId: category.id,
          type,
          businessName,
          tradingName: optionalText(body.tradingName),
          registrationNumber: optionalText(body.registrationNumber),
          taxId: optionalText(body.taxId),
          email,
          phone: optionalText(body.phone),
          address: optionalText(body.address),
          city: optionalText(body.city),
          country,
          website: optionalText(body.website),
          description: optionalText(body.description),
          category: optionalText(body.category),
          commissionRate: commission.value,
          isVerified,
          accountStatus,
          executives: [],
          documents: [],
        })
        .returning();

      await tx
        .update(users)
        .set({ businessProfileId: profile.id, isInBusiness: true, businessTypeId: category.id, updatedAt: new Date() })
        .where(eq(users.id, owner.id));

      await tx.insert(kycReviews).values({
        businessProfileId: profile.id,
        status: isVerified ? "approved" : "pending",
        riskTier: "low",
        reviewerId: isVerified ? user.id : null,
        decidedAt: isVerified ? new Date() : null,
      });

      return profile.id;
    });

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      "Created business profile",
      `business-profile/${createdId}`
    );

    const row = await providerRecord(createdId);
    return NextResponse.json(row ? toProvider(row) : { id: createdId }, { status: 201 });
  } catch (err) {
    console.error("Create provider error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    await ensureBusinessTypes();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const id = parseId(new URL(req.url).searchParams.get("id") ?? "");
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [profile] = await db.select().from(businessProfiles).where(eq(businessProfiles.id, id)).limit(1);
    if (!profile) return NextResponse.json({ error: "Provider not found" }, { status: 404 });

    const body = await req.json();
    const patch: Partial<typeof businessProfiles.$inferInsert> = {};

    if (body.businessName !== undefined) {
      const businessName = String(body.businessName).trim();
      if (!businessName) return NextResponse.json({ error: "businessName cannot be empty" }, { status: 400 });
      patch.businessName = businessName;
    }
    if (body.type !== undefined) {
      if (!profileTypes.includes(body.type)) {
        return NextResponse.json({ error: "type must be individual or company" }, { status: 400 });
      }
      patch.type = body.type;
    }
    if (body.tradingName !== undefined) patch.tradingName = optionalText(body.tradingName);
    if (body.registrationNumber !== undefined) patch.registrationNumber = optionalText(body.registrationNumber);
    if (body.taxId !== undefined) patch.taxId = optionalText(body.taxId);
    if (body.email !== undefined) {
      const email = optionalText(body.email)?.toLowerCase() ?? null;
      if (email && !isValidEmail(email)) {
        return NextResponse.json({ error: "Enter a valid business email address" }, { status: 400 });
      }
      patch.email = email;
    }
    if (body.phone !== undefined) patch.phone = optionalText(body.phone);
    if (body.address !== undefined) patch.address = optionalText(body.address);
    if (body.city !== undefined) patch.city = optionalText(body.city);
    if (body.country !== undefined) patch.country = optionalText(body.country);
    if (body.website !== undefined) patch.website = optionalText(body.website);
    if (body.description !== undefined) patch.description = optionalText(body.description);
    if (body.category !== undefined) patch.category = optionalText(body.category);
    if (body.commissionRate !== undefined) {
      const commission = parseCommission(body.commissionRate);
      if (!commission.ok) {
        return NextResponse.json({ error: "commissionRate must be between 0 and 100" }, { status: 400 });
      }
      patch.commissionRate = commission.value;
    }
    if (body.accountStatus !== undefined) {
      if (!statuses.includes(body.accountStatus)) {
        return NextResponse.json({ error: "accountStatus must be active or suspended" }, { status: 400 });
      }
      patch.accountStatus = body.accountStatus;
    }
    if (body.isVerified !== undefined) patch.isVerified = Boolean(body.isVerified);

    let category: Awaited<ReturnType<typeof resolveBusinessType>> = null;
    if (body.businessTypeId !== undefined) {
      if (body.businessTypeId === null || String(body.businessTypeId).trim() === "") {
        patch.businessTypeId = null;
      } else {
        category = await resolveBusinessType(body.businessTypeId);
        if (!category) return NextResponse.json({ error: "Choose a valid service category" }, { status: 400 });
        patch.businessTypeId = category.id;
      }
    }

    const ownerName = body.ownerName !== undefined ? String(body.ownerName).trim() : undefined;
    if (ownerName !== undefined && !ownerName) {
      return NextResponse.json({ error: "ownerName cannot be empty" }, { status: 400 });
    }

    if (!Object.keys(patch).length && ownerName === undefined) {
      return NextResponse.json({ error: "No fields to update" }, { status: 400 });
    }

    await db.transaction(async (tx) => {
      if (Object.keys(patch).length) {
        await tx
          .update(businessProfiles)
          .set({ ...patch, updatedAt: new Date() })
          .where(eq(businessProfiles.id, id));
      }

      const ownerPatch: Partial<typeof users.$inferInsert> = {};
      if (ownerName !== undefined) ownerPatch.name = ownerName;
      if (category !== null) ownerPatch.businessTypeId = category.id;
      else if (body.businessTypeId !== undefined && patch.businessTypeId === null) ownerPatch.businessTypeId = null;
      if (Object.keys(ownerPatch).length) {
        await tx
          .update(users)
          .set({ ...ownerPatch, updatedAt: new Date() })
          .where(eq(users.id, profile.userId));
      }

      if (body.isVerified !== undefined) {
        const nextStatus = patch.isVerified ? "approved" : "re-verification";
        const [existingReview] = await tx
          .select()
          .from(kycReviews)
          .where(eq(kycReviews.businessProfileId, id))
          .limit(1);
        if (existingReview) {
          await tx
            .update(kycReviews)
            .set({
              status: nextStatus,
              reviewerId: user.id,
              decidedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(kycReviews.id, existingReview.id));
        } else {
          await tx.insert(kycReviews).values({
            businessProfileId: id,
            status: nextStatus,
            riskTier: "low",
            reviewerId: user.id,
            decidedAt: new Date(),
          });
        }
      }
    });

    const action =
      body.accountStatus === "suspended" && profile.accountStatus !== "suspended"
        ? "Suspended account"
        : body.accountStatus === "active" && profile.accountStatus === "suspended"
          ? "Reactivated account"
          : body.isVerified !== undefined
            ? "Updated business verification"
            : "Updated business profile";
    await createPlatformAudit(user.email ?? `user-${user.id}`, action, `business-profile/${id}`);

    const row = await providerRecord(id);
    return NextResponse.json(row ? toProvider(row) : { id });
  } catch (err) {
    console.error("Update provider error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const id = parseId(new URL(req.url).searchParams.get("id") ?? "");
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [profile] = await db.select().from(businessProfiles).where(eq(businessProfiles.id, id)).limit(1);
    if (!profile) return NextResponse.json({ error: "Provider not found" }, { status: 404 });

    const [activity] = await db.execute<{ total: string }>(sql`
      SELECT (
        (SELECT COUNT(*) FROM "payments" WHERE "business_profile_id" = ${id}) +
        (SELECT COUNT(*) FROM "bus_bookings" WHERE "business_profile_id" = ${id}) +
        (SELECT COUNT(*) FROM "flight_passengers" WHERE "business_profile_id" = ${id}) +
        (SELECT COUNT(*) FROM "commission_invoices" WHERE "business_profile_id" = ${id}) +
        (SELECT COUNT(*) FROM "payouts" WHERE "business_profile_id" = ${id})
      )::text AS total
    `);
    if (Number(activity?.total ?? 0) > 0) {
      return NextResponse.json(
        {
          error:
            "This business has bookings, payments or invoices and cannot be deleted. Suspend it instead to stop new sales.",
        },
        { status: 409 }
      );
    }

    await db.transaction(async (tx) => {
      await tx.delete(businessProfiles).where(eq(businessProfiles.id, id));
      await tx
        .update(users)
        .set({ isInBusiness: false, businessProfileId: null, updatedAt: new Date() })
        .where(eq(users.id, profile.userId));
    });

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      "Deleted business profile",
      `business-profile/${id}`
    );

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Delete provider error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
