import type { Metadata } from "next";
import TripDetails from "@/components/TripDetails";

export const metadata: Metadata = { title: "Trip details" };

export default async function TripPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return <TripDetails listingKey={decodeURIComponent(key)} />;
}