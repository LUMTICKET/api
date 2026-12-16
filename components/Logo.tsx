import { BRAND_COLORS, MARK_SHAPES, MARK_VIEWBOX } from "@/lib/brand-mark";

/** The Lumina fan mark. `light` swaps navy for white so it reads on dark backgrounds. */
export function LogoMark({ size = 34, light = false }: { size?: number; light?: boolean }) {
  const width = (MARK_VIEWBOX.width / MARK_VIEWBOX.height) * size;
  return (
    <svg width={width} height={size} viewBox={`0 0 ${MARK_VIEWBOX.width} ${MARK_VIEWBOX.height}`} aria-hidden>
      {MARK_SHAPES.map((s, i) => (
        <path key={i} d={s.d} fill={s.color === "gold" ? BRAND_COLORS.gold : light ? "#ffffff" : BRAND_COLORS.navy} />
      ))}
    </svg>
  );
}

/** Mark + "lumticket" wordmark. */
export default function Logo({ href = "/", light = false }: { href?: string; light?: boolean }) {
  return (
    <a href={href} className="lum-logo" aria-label="Lumticket home">
      <LogoMark light={light} />
      <span style={light ? { color: "#fffdf7" } : undefined}>
        lum<span className="lum-gold">ticket</span>
      </span>
    </a>
  );
}
