import { useEffect, useState } from "react";

export type ScoreTone = "excellent" | "good" | "fair" | "poor" | "none";

export function getScoreTone(score: number | null): ScoreTone {
  if (score === null) return "none";
  if (score >= 90) return "excellent";
  if (score >= 75) return "good";
  if (score >= 50) return "fair";
  return "poor";
}

export const scoreToneLabels: Record<ScoreTone, string> = {
  excellent: "Excellent",
  good: "Good",
  fair: "Fair",
  poor: "Needs attention",
  none: "Not scored",
};

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Animates a number from 0 to the target; jumps straight to it when reduced motion is requested. */
export function useCountUp(target: number | null, duration = 1100): number | null {
  const [value, setValue] = useState<number | null>(target === null ? null : 0);
  useEffect(() => {
    if (target === null) {
      setValue(null);
      return;
    }
    if (prefersReducedMotion()) {
      setValue(target);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      setValue(Math.round(target * eased));
      if (progress < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, duration]);
  return value;
}

type GaugeProps = {
  score: number | null;
  size?: "lg" | "sm";
  label: string;
};

const RADIUS = 86;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** Circular score gauge (SVG). The accessible name carries the real value; the visuals are decorative. */
export default function AuditScoreGauge({ score, size = "lg", label }: GaugeProps) {
  const tone = getScoreTone(score);
  const [filled, setFilled] = useState(false);
  const counted = useCountUp(size === "lg" ? score : score, size === "lg" ? 1200 : 800);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setFilled(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const ratio = score === null ? 0 : Math.max(0, Math.min(100, score)) / 100;
  const offset = CIRCUMFERENCE * (1 - (filled ? ratio : 0));
  return (
    <div className={`fp-gauge fp-gauge--${size} fp-tone--${tone}`} role="img" aria-label={label}>
      <svg viewBox="0 0 200 200" aria-hidden="true" focusable="false">
        <circle className="fp-gauge__ticks" cx="100" cy="100" r="96" />
        <circle className="fp-gauge__track" cx="100" cy="100" r={RADIUS} />
        <circle
          className="fp-gauge__value"
          cx="100"
          cy="100"
          r={RADIUS}
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={offset}
          transform="rotate(-90 100 100)"
        />
      </svg>
      <div className="fp-gauge__center" aria-hidden="true">
        <strong>{score === null ? "—" : counted}</strong>
        {score !== null && <span>/ 100</span>}
      </div>
    </div>
  );
}
