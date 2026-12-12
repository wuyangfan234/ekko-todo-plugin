import { useId } from 'react'

// The planet belongs to the empty conversation. Keep Ekko's Interval mark in the app chrome.
// A round dash travels along each ellipse. Reuse the same orbits in front, clipped to the
// near half, so the moons pass behind the planet without measuring or animating in JS.
export function TopicPlanet() {
  const id = useId().replace(/[^\w-]/g, '')
  const paint = name => `url(#ot-${name}-${id})`
  return (
    <svg className="ot-planet" viewBox="0 0 168 112" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id={`ot-body-${id}`} cx="27%" cy="18%" r="85%">
          <stop stopColor="var(--ot-planet-glint)" />
          <stop offset=".34" stopColor="var(--ot-planet-light)" />
          <stop offset=".82" stopColor="var(--ot-planet-shade)" />
          <stop offset="1" stopColor="var(--ot-planet-edge)" />
        </radialGradient>
        <linearGradient id={`ot-ring-${id}`}>
          <stop stopColor="currentColor" stopOpacity=".4" />
          <stop offset=".42" stopColor="var(--ot-planet-glint)" />
          <stop offset="1" stopColor="currentColor" />
        </linearGradient>
        <clipPath id={`ot-near-${id}`}><rect x="-80" width="160" height="32" /></clipPath>
        <g id={`ot-orbits-${id}`}>
          <ellipse rx="71" ry="22" stroke="currentColor" opacity=".44" strokeDasharray="1.5 4" />
          <ellipse rx="61" ry="18" stroke={paint('ring')} strokeWidth="2.5" />
          <ellipse rx="56" ry="16" stroke="currentColor" opacity=".32" />
          <g stroke="currentColor" strokeLinecap="round" strokeDasharray="0 1000">
            <ellipse className="ot-moon" rx="61" ry="18" pathLength="1000" strokeWidth="8" />
            <ellipse className="ot-moon ot-moon--outer" rx="71" ry="22" pathLength="1000" strokeWidth="5" />
          </g>
        </g>
      </defs>
      <g transform="translate(84 56)">
        <g transform="rotate(-23)">
          <use href={`#ot-orbits-${id}`} />
          <circle r="33" fill={paint('body')} />
          <path d="M-31 -9 A32 32 0 0 1 17 -27" stroke="var(--ot-planet-glint)" strokeWidth="1.4" opacity=".8" />
          <path d="M-31 -12 Q0 4 31 -12 M-32 -5 Q0 12 32 -5" stroke="var(--ot-planet-glint)" opacity=".14" />
          <use href={`#ot-orbits-${id}`} clipPath={paint('near')} />
        </g>
        <path d="M-52 -31v10m-5 -5h10M51 22v7m-3.5 -3.5h7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" opacity=".7" />
        <circle cx="-30" cy="40" r="1.4" fill="currentColor" />
        <circle cx="32" cy="-43" r="1.8" fill="currentColor" />
      </g>
    </svg>
  )
}
