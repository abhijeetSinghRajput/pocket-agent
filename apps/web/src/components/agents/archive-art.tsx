import { cn } from '@/lib/utils';

/**
 * The Archives empty state's picture, as in the app (apps/mobile/src/features/sessions/archive-art.tsx):
 * a list of chats, a dashed arrow, and the archive box they go into. Its greys follow light and dark
 * (the `dark:` colours); the arrow is the accent.
 */
export function ArchiveArt({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 775 421" aria-hidden className={cn('h-auto w-64', className)}>
      {/* The chat list: two chats, each an avatar and two lines. */}
      <rect x={32} y={73} width={396} height={275} rx={40} className="fill-[#e3e4e8] dark:fill-[#26272b]" />
      <g className="fill-[#c8cad0] dark:fill-[#46474d]">
        <circle cx={117} cy={152} r={36} />
        <rect x={182} y={120} width={186} height={22} rx={11} />
        <rect x={182} y={163} width={151} height={22} rx={11} opacity={0.85} />
        <circle cx={117} cy={270} r={36} />
        <rect x={182} y={238} width={186} height={22} rx={11} />
        <rect x={182} y={280} width={96} height={21} rx={10.5} opacity={0.85} />
      </g>

      {/* Into the archive. */}
      <g fill="none" className="stroke-primary" strokeWidth={5} strokeLinecap="round">
        <path d="M428 128 C 478 106, 545 118, 569 178" strokeDasharray="12 9" />
        <path d="M556 177 L 571 191 L 580 172" strokeLinejoin="round" />
      </g>

      {/* The archive box, a chat (the blue card) going in. */}
      <path
        d="M598 222 C 600 206, 612 198, 628 198 L 660 198 L 660 222 Z"
        className="fill-[#8e9199] dark:fill-[#2f3138]"
      />
      <g transform="rotate(20 667 196)">
        <rect x={631} y={170} width={72} height={52} rx={9} fill="#1c7fb0" />
        <rect x={638} y={177} width={58} height={38} rx={6} fill="#13618a" opacity={0.55} />
      </g>
      <rect x={567} y={220} width={174} height={138} rx={12} className="fill-[#a7aab2] dark:fill-[#55575e]" />
      <g className="fill-[#bbbec5] dark:fill-[#6a6c73]">
        <rect x={567} y={220} width={174} height={26} rx={12} />
        <rect x={567} y={234} width={174} height={12} />
      </g>

      {/* The archive mark on its front. */}
      <rect x={625} y={268} width={57} height={62} rx={9} className="fill-white dark:fill-[#f4f4f5]" />
      <rect
        x={625}
        y={283}
        width={57}
        height={3}
        opacity={0.5}
        className="fill-[#a7aab2] dark:fill-[#55575e]"
      />
      <path d="M653.5 296 V 316 M643.5 306 H 663.5" stroke="#2a2b30" strokeWidth={6} strokeLinecap="round" />
    </svg>
  );
}
