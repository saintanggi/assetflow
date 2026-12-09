import { useId } from "react";

/**
 * Maskot "Agent" — robot asisten gudang AssetFlow.
 * Dipakai di tombol melayang, header panel chat, dan avatar pesan asisten.
 * Wajah putih di atas lingkaran biru (logo tetap, sama di mode terang/gelap).
 * Mata berkedip dan lampu antena berdenyut lewat class CSS di index.css
 * (agent-eyes, agent-antenna-dot); dihentikan saat prefers-reduced-motion.
 */
export function AgentMascot({ className }: { className?: string }) {
  const gradientId = useId();
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden="true">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#3b82f6" />
          <stop offset="100%" stopColor="#1d4ed8" />
        </linearGradient>
      </defs>
      <circle cx="24" cy="24" r="24" fill={`url(#${gradientId})`} />
      {/* Antena */}
      <line
        x1="24"
        y1="15"
        x2="24"
        y2="9"
        stroke="#ffffff"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
      <circle className="agent-antenna-dot" cx="24" cy="7" r="2.6" fill="#fbbf24" />
      {/* Kepala robot */}
      <rect x="10" y="15" width="28" height="23" rx="9" fill="#ffffff" />
      {/* Mata (berkedip) */}
      <g className="agent-eyes">
        <circle cx="19" cy="25" r="2.6" fill="#1f2937" />
        <circle cx="29" cy="25" r="2.6" fill="#1f2937" />
      </g>
      {/* Pipi */}
      <circle cx="15.5" cy="30" r="1.8" fill="#fca5a5" opacity="0.7" />
      <circle cx="32.5" cy="30" r="1.8" fill="#fca5a5" opacity="0.7" />
      {/* Senyum */}
      <path
        d="M19.5 30.5 Q24 34.5 28.5 30.5"
        stroke="#1f2937"
        strokeWidth="2"
        fill="none"
        strokeLinecap="round"
      />
    </svg>
  );
}
