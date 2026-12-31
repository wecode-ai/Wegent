import type { SVGProps } from "react";

export function FastModeIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      <path
        fill="currentColor"
        d="M9 1.2q.9-.8.8.4l-.6 4.6h4q1 0 .3.9l-7 7.7q-.8.7-.7-.4l.6-4.9H2.8q-1 0-.3-.9Z"
      />
    </svg>
  );
}
