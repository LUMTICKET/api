"use client";

import { useEffect, useState } from "react";
import { MapContainer, TileLayer, Marker, Popup, Polyline, useMap } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { Coords } from "@/lib/geo";
import { getRoute } from "@/lib/geo";

const icon = L.icon({
  iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
  iconSize: [25, 41],
  iconAnchor: [12, 41],
  popupAnchor: [1, -34],
  shadowSize: [41, 41],
});

const userIcon = L.divIcon({
  className: "lum-map-user",
  html: '<span style="display:block;width:16px;height:16px;border-radius:50%;background:#1e6bff;border:3px solid #fff;box-shadow:0 0 0 2px #1e6bff55"></span>',
  iconSize: [16, 16],
  iconAnchor: [8, 8],
});

function FitBounds({ points }: { points: Coords[] }) {
  const map = useMap();
  useEffect(() => {
    if (points.length < 2) return;
    const bounds = L.latLngBounds(points.map((p) => [p.lat, p.lng]));
    map.fitBounds(bounds, { padding: [50, 50], maxZoom: 12 });
  }, [map, points]);
  return null;
}

export default function TripMap({
  user,
  destination,
  destinationLabel,
}: {
  user: Coords | null;
  destination: Coords | null;
  destinationLabel: string;
}) {
  const [mounted, setMounted] = useState(false);
  const [route, setRoute] = useState<Coords[] | null>(null);
  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!user || !destination) {
      setRoute(null);
      return;
    }
    let cancelled = false;
    getRoute(user, destination).then((r) => {
      if (cancelled) return;
      setRoute(r && r.length > 1 ? r : null);
    });
    return () => {
      cancelled = true;
    };
  }, [user, destination]);

  if (!mounted) return <div className="lum-map-placeholder" />;

  const center: Coords = user ?? destination ?? { lat: -13.9626, lng: 33.7741 };
  const points: Coords[] = [];
  if (user) points.push(user);
  if (destination) points.push(destination);

  const linePositions: [number, number][] =
    route && route.length > 1
      ? route.map((p) => [p.lat, p.lng])
      : user && destination
        ? [
            [user.lat, user.lng],
            [destination.lat, destination.lng],
          ]
        : [];

  return (
    <div className="lum-map-wrap">
      <MapContainer
        center={[center.lat, center.lng]}
        zoom={17}
        scrollWheelZoom={true}
        attributionControl={false}
        className="lum-map"
      >
        <TileLayer
          attribution=""
          url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
        />
        {user && (
          <Marker position={[user.lat, user.lng]} icon={userIcon}>
            <Popup>You are here</Popup>
          </Marker>
        )}
        {destination && (
          <Marker position={[destination.lat, destination.lng]} icon={icon}>
            <Popup>{destinationLabel}</Popup>
          </Marker>
        )}
        {linePositions.length > 1 && (
          <Polyline
            positions={linePositions}
            pathOptions={{ color: "#e11d48", weight: 3, dashArray: "8 6" }}
          />
        )}
      </MapContainer>
    </div>
  );
}