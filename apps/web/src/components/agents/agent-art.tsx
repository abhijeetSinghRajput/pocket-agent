import type { ProviderId } from '@pocket-agent/protocol';
import { AgentLogo } from '@/components/agents/agent-logos';
import { cn } from '@/lib/utils';

/**
 * The Agents page's empty states, as in the app (apps/mobile/src/features/agents/agent-art.tsx):
 * Finished is a calendar with a check and a clock; Sub-agents a resting laptop with the agents
 * around it. Greys follow light and dark (the `dark:` colours); the accents are the primary colour.
 */

const W = 360;
const H = 240;

const sparkle = (x: number, y: number, s: number) =>
  `M${x} ${y - s}Q${x} ${y} ${x + s} ${y}Q${x} ${y} ${x} ${y + s}Q${x} ${y} ${x - s} ${y}Q${x} ${y} ${x} ${y - s}Z`;

const TICKS = Array.from({ length: 12 }, (_, i) => {
  const a = (i * Math.PI) / 6;
  return {
    x1: 262 + Math.sin(a) * 30,
    y1: 178 - Math.cos(a) * 30,
    x2: 262 + Math.sin(a) * 34,
    y2: 178 - Math.cos(a) * 34,
    major: i % 3 === 0,
  };
});

/** Finished: a calendar with a check, and a clock. */
export function FinishedArt({ className }: { className?: string }) {
  return (
    <svg viewBox={`0 0 ${W} ${H}`} aria-hidden className={cn('h-auto w-72', className)}>
      <ellipse cx={185} cy={214} rx={140} ry={16} className="fill-[#e1e2e6] dark:fill-[#17171a]" />
      <path
        d="M62 178C48 150 78 128 108 138L120 204C92 208 72 198 62 178Z"
        className="fill-[#d7d9de] dark:fill-[#1f1f23]"
      />
      <g transform="rotate(-8 178 132)">
        <rect x={96} y={66} width={166} height={136} rx={18} className="fill-[#9a9ea7] dark:fill-[#3d3e45]" />
        <g className="fill-[#7f838c] dark:fill-[#55575f]">
          <rect x={96} y={66} width={166} height={36} rx={18} />
          <rect x={96} y={86} width={166} height={16} />
        </g>
        <g className="fill-[#6b6f78] dark:fill-[#6b6d75]">
          <rect x={128} y={50} width={14} height={34} rx={7} />
          <rect x={216} y={50} width={14} height={34} rx={7} />
        </g>
        <path
          d="M144 146L164 166L208 120"
          fill="none"
          strokeWidth={13}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="stroke-white dark:stroke-[#f4f4f5]"
        />
      </g>
      <circle cx={262} cy={178} r={46} className="fill-[#7f838c] dark:fill-[#2b2c31]" />
      <circle cx={262} cy={178} r={38} className="fill-white dark:fill-[#e9e9ec]" />
      <g strokeLinecap="round" className="stroke-[#3a3c42] dark:stroke-[#26272c]">
        {TICKS.map((t, i) => (
          <line key={i} x1={t.x1} y1={t.y1} x2={t.x2} y2={t.y2} strokeWidth={t.major ? 3 : 1.6} />
        ))}
        <line x1={262} y1={178} x2={262} y2={152} strokeWidth={5} />
        <line x1={262} y1={178} x2={281} y2={189} strokeWidth={5} />
      </g>
      <circle cx={262} cy={178} r={4} className="fill-[#3a3c42] dark:fill-[#26272c]" />
      <path d={sparkle(80, 58, 13)} className="fill-[#a7aab2] dark:fill-[#8a8c93]" />
      <path d={sparkle(62, 100, 7)} className="fill-primary" />
      <g strokeWidth={6} strokeLinecap="round" className="stroke-primary">
        <line x1={284} y1={50} x2={291} y2={36} />
        <line x1={299} y1={66} x2={315} y2={56} />
        <line x1={304} y1={86} x2={322} y2={86} />
      </g>
    </svg>
  );
}

/** Where each agent sits around the laptop (its tile's centre, in the drawing's units). */
const AROUND: { provider: ProviderId; x: number; y: number }[] = [
  { provider: 'claude-code', x: 96, y: 58 },
  { provider: 'codex', x: 206, y: 34 },
  { provider: 'copilot', x: 290, y: 92 },
  { provider: 'antigravity', x: 74, y: 150 },
];
const TILE = 46;

/** Sub-agents: a resting laptop, the agents around it. */
export function SubagentsArt({ className }: { className?: string }) {
  return (
    <div className={cn('relative w-72', className)} aria-hidden>
      <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full">
        <ellipse cx={180} cy={212} rx={128} ry={16} className="fill-[#e1e2e6] dark:fill-[#17171a]" />
        <g
          fill="none"
          strokeWidth={2.5}
          strokeDasharray="5 7"
          strokeLinecap="round"
          className="stroke-[#c4c6cc] dark:stroke-[#3a3b40]"
        >
          <path d="M112 44C140 22 170 20 186 26" />
          <path d="M228 36C262 40 284 60 290 70" />
          <path d="M292 116C302 140 298 164 282 182" />
          <path d="M62 128C56 104 66 84 80 74" />
          <path d="M88 172C96 190 108 198 120 202" />
        </g>
        <g className="fill-white dark:fill-[#232327]">
          {AROUND.map((a) => (
            <rect key={a.provider} x={a.x - TILE / 2} y={a.y - TILE / 2} width={TILE} height={TILE} rx={13} />
          ))}
        </g>
        <rect x={120} y={86} width={130} height={96} rx={12} className="fill-[#8d919a] dark:fill-[#4a4c54]" />
        <rect x={130} y={96} width={110} height={74} rx={6} className="fill-[#2a2b30] dark:fill-[#141417]" />
        <g
          fill="none"
          strokeWidth={4}
          strokeLinecap="round"
          className="stroke-[#a6a8af] dark:stroke-[#9fa1a8]"
        >
          <path d="M157 126Q166 135 175 126" />
          <path d="M195 126Q204 135 213 126" />
          <path d="M176 146Q185 154 194 146" />
        </g>
        <path
          d="M104 182H266L259 195Q258 197 255 197H115Q112 197 111 195Z"
          className="fill-[#a7aab2] dark:fill-[#5d5f67]"
        />
        <g className="fill-[#a7aab2] dark:fill-[#8a8c93]">
          <path d={sparkle(118, 92, 6)} />
          <path d={sparkle(258, 52, 6)} />
          <path d={sparkle(312, 148, 7)} />
        </g>
        <g strokeWidth={6} strokeLinecap="round" className="stroke-primary">
          <line x1={268} y1={172} x2={274} y2={158} />
          <line x1={278} y1={186} x2={292} y2={178} />
        </g>
      </svg>
      {AROUND.map((a) => (
        <span
          key={a.provider}
          className="absolute grid place-items-center"
          style={{
            left: `${((a.x - TILE / 2) / W) * 100}%`,
            top: `${((a.y - TILE / 2) / H) * 100}%`,
            width: `${(TILE / W) * 100}%`,
            height: `${(TILE / H) * 100}%`,
          }}
        >
          <AgentLogo provider={a.provider} className="size-[52%]" />
        </span>
      ))}
    </div>
  );
}
