'use client';




import styles from './slider.module.css';

export function Slider({ labels, value, onChange, ariaLabel, valueText, disabled = false }: {
  labels: readonly string[];
  /** Index of the selected stop. */
  value: number;
  onChange: (index: number) => void;
  ariaLabel: string;
  valueText: string;
  disabled?: boolean;
}) {
  // The fill runs from the track's first stop to the thumb centre of the selected stop.
  const fillWidth = `calc((100% - 2 * var(--slider-inset)) * ${value} / ${Math.max(1, labels.length - 1)})`;
  return (
    <div className={styles.root} data-slider>
      <div className={styles.track}>
        <div className={styles.rail} aria-hidden="true" />
        <div className={styles.fill} style={{ width: fillWidth }} aria-hidden="true" />
        <div className={styles.ticks} aria-hidden="true">
          {labels.map((label, index) => (
            <span key={label} className={styles.stop}>
              <span className={styles.dot} data-filled={index <= value || undefined} />
            </span>
          ))}
        </div>
        <input
          type="range"
          className={styles.range}
          min={0}
          max={labels.length - 1}
          step={1}
          value={value}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-valuetext={valueText}
          onChange={(event) => onChange(Number(event.target.value))}
        />
      </div>
      <div className={styles.labels} aria-hidden="true">
        {labels.map((label, index) => (
          <span key={label} className={styles.stop}>
            <span className={styles.label} data-active={index === value || undefined}>{label}</span>
          </span>
        ))}
      </div>
    </div>
  );
}
