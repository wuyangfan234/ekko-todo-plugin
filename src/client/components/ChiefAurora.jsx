import React from 'react'

// Todo #220 方案 C 极光流体: the Chief chat column's background layer. Pure CSS (styles.css "#220 Chief aurora"):
// three resident aurora bands (brand / wisteria / teal) that flow sideways across the column (Todo #226), plus a
// running band and a waiting-for-you band, driven by data-state. No hooks, no state, no JS animation;
// aria-hidden and pointer-events:none.
export const AURORA_STATES = ['idle', 'run', 'wait']
export const AURORA_BLOBS = ['c1', 'c2', 'c3', 'run', 'wait']

export function ChiefAurora({ state }) {
  const s = AURORA_STATES.includes(state) ? state : 'idle'
  return (
    <div className={`ot-aurora ot-aurora--${s}`} data-state={s} data-testid="chief-aurora" aria-hidden="true">
      {AURORA_BLOBS.map(name => (
        <span key={name} className={`ot-aurora-blob ot-aurora-${name}`} />
      ))}
    </div>
  )
}
