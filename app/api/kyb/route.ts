import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { businessProfiles, kycReviews, users } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { isValidEmail } from "@/lib/auth";
import { ensureAuthSchema } from "@/lib/ensure-auth-schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { eq } from "drizzle-orm";

export async function POST(req: NextRequest) {
  try {
    await ensureAuthSchema();

    const user = await getCurrentUser(req);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // The kyc_reviews row created below needs the operational schema.
    await ensureOperationalSchema();

    const body = await req.json();

    // Validate required fields
    if (!body.businessName || !body.email || !body.phone || !body.address || !body.city || !body.country) {
      return NextResponse.json(
        { error: "Missing required fields" },
        { status: 400 }
      );
    }

    if (!isValidEmail(body.email)) {
      return NextResponse.json(
        { error: "Enter a valid email address" },
        { status: 400 }
      );
    }

    // Check if user already has a profile
    const existing = await db
      .select()
      .from(businessProfiles)
      .where(eq(businessProfiles.userId, user.ownerId))
      .limit(1);

    if (existing.length > 0) {
      return NextResponse.json(
        { error: "Business profile already exists" },
        { status: 409 }
      );
    }

    const [profile] = await db
      .insert(businessProfiles)
      .values({
        userId: user.id,
        businessTypeId: user.businessTypeId ?? null,
        type: body.type || "individual",
        businessName: body.businessName,
        tradingName: body.tradingName || null,
        registrationNumber: body.registrationNumber || null,
        taxId: body.taxId || null,
        email: body.email,
        phone: body.phone,
        address: body.address,
        city: body.city,
        country: body.country,
        website: body.website || null,
        description: body.description || null,
        category: body.category || null,
        isVerified: false,
        executives: body.executives || [],
        documents: body.documents || [],
      })
      .returning();

    // Seed a pending KYC review so the platform review queue picks up new
    // businesses immediately.
    const [kycReview] = await db
      .insert(kycReviews)
      .values({ businessProfileId: profile.id, status: "pending", riskTier: "low" })
      .returning();

    // Link the account to the business it just created.
    await db
      .update(users)
      .set({
        isInBusiness: true,
        businessProfileId: profile.id,
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id));

    return NextResponse.json({ ...profile, kycReview }, { status: 201 });
  } catch (err) {
    console.error("KYB create error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** Get current user's own business profile */
export async function GET(req: NextRequest) {
  try {
    await ensureAuthSchema();

    const user = await getCurrentUser(req);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const [profile] = await db
      .select()
      .from(businessProfiles)
      .where(eq(businessProfiles.userId, user.ownerId))
      .limit(1);

    if (!profile) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    if (user.ownerId !== user.id) {
      const { id, businessName, email, phone, address, city, country, type, isVerified } = profile;
      return NextResponse.json({ id, businessName, email, phone, address, city, country, type, isVerified });
    }
    return NextResponse.json(profile);
  } catch (err) {
    console.error("KYB get error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}