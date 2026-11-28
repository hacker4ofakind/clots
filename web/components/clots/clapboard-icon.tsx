import { FilmSlateIcon, GlobeSimpleIcon } from "@phosphor-icons/react";

/**
 * The one custom icon of the design system: Phosphor's FilmSlate (regular), tilted 8 degrees anticlockwise, with GlobeSimple (bold) at
 * 30% of its size centred on the board. It marks Clapboards (the chat header's button, the link card, the lists) and takes the current colour.
 */
export function ClapboardIcon({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 256 256" width={size} height={size} fill="currentColor" className={className} aria-hidden="true" focusable="false">
      <g transform="rotate(-8 128 128)">
        <FilmSlateIcon x={0} y={0} width={256} height={256} weight="regular" />
        <GlobeSimpleIcon x={88} y={118} width={80} height={80} weight="bold" />
      </g>
    </svg>
  );
}
