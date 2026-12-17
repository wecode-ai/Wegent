import { memo, type CSSProperties } from 'react'
import styles from './ReasoningSlider.module.css'
import { persistentHoldMs } from './usePersistentPull'

const starCount = 29

function sample(seed: number) {
  const value = Math.sin(seed) * 10000
  return value - Math.floor(value)
}

// Keep a stable spread across renders. Each extra slider tick travels opposite a star.
function particle(index: number) {
  const tick = index >= starCount
  const seed = (index % starCount) * 4
  const x = sample(seed + 1)
  const y = sample(seed + 2)
  const phase = (sample(seed + 3) + (tick ? 0.5 : 0)) % 1
  const style = {
    width: `${30 + x * 18}%`,
    height: 5 + y * 5,
    opacity: 0.4 + y * 0.4,
    '--size': `${tick ? 3.6 : 1.2 + 2 * sample(seed + 4)}px`,
    '--period': `${(2 * Math.PI) / (0.533 * (1.8 + y))}s`,
    '--phase': -phase,
  } as CSSProperties
  return <span key={index} className={styles.particle} style={style} />
}

export const PersistentModeTrack = memo(function PersistentModeTrack({
  steps,
  fast,
}: {
  steps: number
  fast: boolean
}) {
  return (
    <div aria-hidden="true" className={`${styles.persistentTrack} mt-2.5 md:mt-1`} data-fast={fast}>
      <div className={styles.orbit} style={{ animationDuration: `${persistentHoldMs}ms` }}>
        {Array.from({ length: starCount + Math.min(steps, starCount) }, (_, i) => particle(i))}
      </div>
    </div>
  )
})
