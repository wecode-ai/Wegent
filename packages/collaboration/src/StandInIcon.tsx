import { useId } from "react";

/** The right-hand shadow separates into a faceless double. */
export function StandInIcon({
  enabled = false,
  figure,
  className = "h-7 w-7",
}: {
  figure?: "human" | "stand-in";
  enabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const figureId = `${id}-figure`;
  const shadowMaskId = `${id}-shadow`;
  const primaryTransform = "translate(1.2 2.1) scale(0.85)";
  return (
    <svg
      className={`stand-in-icon ${className}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-figure={figure}
      data-state={enabled ? "enabled" : "disabled"}
    >
      <defs>
        <g id={figureId}>
          <circle cx="8" cy="8.6" r="3.65" />
          <path d="M1 22q0-7.5 7-7.5t7 7.5q-7 2-14 0Z" />
        </g>
        <mask
          id={shadowMaskId}
          maskUnits="userSpaceOnUse"
          x="0"
          y="0"
          width="24"
          height="24"
        >
          <rect width="24" height="24" fill="white" stroke="none" />
          <use
            href={`#${figureId}`}
            transform={primaryTransform}
            fill="black"
            stroke="black"
          />
        </mask>
      </defs>
      {figure ? (
        <use
          href={`#${figureId}`}
          transform="translate(4 -2)"
          className={figure === "human" ? "fill-background" : "fill-current"}
        />
      ) : (
        <>
          <g className="text-text-primary" mask={`url(#${shadowMaskId})`}>
            <g className="stand-in-icon-shadow">
              <use href={`#${figureId}`} fill="currentColor" stroke="none" />
            </g>
          </g>
          <use href={`#${figureId}`} transform={primaryTransform} />
        </>
      )}
    </svg>
  );
}
