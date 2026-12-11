export function ActivityShimmerText({
  children,
  variant,
  className = '',
}: {
  children: string
  variant: 'thinking' | 'tool'
  className?: string
}) {
  return (
    <span
      className={`activity-shimmer-text ${variant === 'thinking' ? 'waiting-thinking-text' : 'tool-activity-shimmer'} ${className}`}
    >
      {children}
      <span aria-hidden="true" className="activity-shimmer-highlight">
        <span className="activity-shimmer-sweep">
          <span className="activity-shimmer-band" data-text={children} />
        </span>
      </span>
    </span>
  )
}
