


export function MuteIcon({ muted }: { muted: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2 6h3l4-3.5v11L5 10H2V6z" fill="currentColor" />
      {muted ? (
        <path
          d="M11 6l4 4m0-4l-4 4"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      ) : (
        <path
          d="M11 5.5c1 .8 1 4.2 0 5M13 4c1.8 1.6 1.8 6.4 0 8"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          fill="none"
        />
      )}
    </svg>
  );
}
