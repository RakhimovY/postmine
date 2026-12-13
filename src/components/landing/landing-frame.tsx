const CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const;



export function LandingFrame() {
  return (
    <div className="bg-fx" aria-hidden="true">
      <div className="land-frame land-frame--top" />
      <div className="land-frame land-frame--right" />
      <div className="land-frame land-frame--bottom" />
      <div className="land-frame land-frame--left" />
      {CORNERS.map((corner) => (
        <svg key={corner} className={`land-corner land-corner--${corner}`} width="50" height="50" viewBox="0 0 50 50" fill="none">
          <path d="M5.50871e-06 0C-0.00788227 37.3001 8.99616 50.0116 50 50H5.50871e-06V0Z" fill="currentColor" />
        </svg>
      ))}
    </div>
  );
}
