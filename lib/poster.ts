/**
 * Event poster / flyer helpers.
 *
 * Business owners upload a poster from the business dashboard. The browser
 * resizes it and sends it as a data URL (data:image/jpeg;base64,...), which is
 * stored in `events.image`. Public clients never receive the raw data URL in
 * list responses; they get a small `/api/events/:id/poster` URL instead, which
 * is cacheable and keeps catalog payloads light.
 */

const DATA_URL = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;

/** Max decoded poster size (bytes). The dashboard compresses well below this. */
export const MAX_POSTER_BYTES = 1_500_000;

export type PosterCheck = { ok: true; value: string | null } | { ok: false; error: string };

/** Validate the `image` field of a create/update request. null/"" clears the poster. */
export function validatePoster(input: unknown): PosterCheck {
  if (input === null || input === "") return { ok: true, value: null };
  if (typeof input !== "string") return { ok: false, error: "image must be a string" };

  if (/^https:\/\//i.test(input)) {
    if (input.length > 2000) return { ok: false, error: "image URL is too long" };
    return { ok: true, value: input };
  }

  const match = DATA_URL.exec(input);
  if (!match) return { ok: false, error: "Poster must be a JPEG, PNG or WebP image" };
  const bytes = Math.floor((match[2].length * 3) / 4);
  if (bytes > MAX_POSTER_BYTES) {
    return { ok: false, error: "Poster is too large. Please upload an image under 1.5 MB." };
  }
  return { ok: true, value: input };
}

export function isDataUrl(value: string | null | undefined): value is string {
  return !!value && value.startsWith("data:image/");
}

/** The value API clients should see for an event's poster. */
export function publicPosterUrl(eventId: number, image: string | null, version?: Date | string | null) {
  if (!image) return null;
  if (!isDataUrl(image)) return image;
  const v = version ? new Date(version).getTime() : 0;
  return `/api/events/${eventId}/poster?v=${v}`;
}

/** The value API clients should see for a bus trip's photo. Same rules as event posters. */
export function publicScheduleImageUrl(scheduleId: number, image: string | null, version?: Date | string | null) {
  if (!image) return null;
  if (!isDataUrl(image)) return image;
  const v = version ? new Date(version).getTime() : 0;
  return `/api/schedules/${scheduleId}/image?v=${v}`;
}

/** The value API clients should see for a bus photo in the fleet. */
export function publicVehiclePhotoUrl(vehicleId: number, image: string | null, version?: Date | string | null) {
  if (!image) return null;
  if (!isDataUrl(image)) return image;
  const v = version ? new Date(version).getTime() : 0;
  return `/api/fleet/${vehicleId}/photo?v=${v}`;
}

/**
 * One public image answer for a stored upload (event poster, trip photo or
 * bus photo). Uploads are data URLs in the database, so they are streamed
 * back as image bytes; a plain https link redirects to that picture.
 */
export function storedImageResponse(image: string | null | undefined): Response | null {
  if (!image) return null;
  if (!isDataUrl(image)) {
    return new Response(null, { status: 302, headers: { Location: image } });
  }
  const decoded = decodeDataUrl(image);
  if (!decoded) return null;
  return new Response(new Uint8Array(decoded.bytes), {
    status: 200,
    headers: {
      "Content-Type": decoded.contentType,
      // The URL carries ?v=<updatedAt>, so it is safe to cache hard.
      "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

export function decodeDataUrl(value: string): { contentType: string; bytes: Buffer } | null {
  const match = DATA_URL.exec(value);
  if (!match) return null;
  return { contentType: match[1], bytes: Buffer.from(match[2], "base64") };
}
