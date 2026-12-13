'use client';

import styles from './switch.module.css';

/** On/off control (role switch). The `btn` class keeps the shared phone hit area; the track and dot are the product tokens.
 *  `labelFirst`: the label sits on the left and the switch on the right of a full-width row (the filter sheet's rows).
 *  `hideLabel`: the label is only the accessible name; the surrounding row shows the text beside the switch. */
export function Switch({ checked, label, hideLabel = false, disabled, busy, onChange, labelFirst = false }: { checked: boolean; label: string; hideLabel?: boolean; disabled?: boolean; busy?: boolean; onChange: (next: boolean) => void; labelFirst?: boolean }) {
  const track = <span className={styles.switchTrack} data-on={checked || undefined} aria-hidden="true"><span className={styles.switchDot} /></span>;
  return <button type="button" role="switch" aria-checked={checked} aria-label={hideLabel ? label : undefined} aria-busy={busy || undefined} disabled={disabled} className={`btn ${styles.switchRow} ${labelFirst ? styles.labelFirst : ''}`} onClick={() => onChange(!checked)}>
    {hideLabel ? track : labelFirst ? <><span>{label}</span>{track}</> : <>{track}<span>{label}</span></>}
  </button>;
}
