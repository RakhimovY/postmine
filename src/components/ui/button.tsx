import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"
import { Hint } from "./tooltip"

/**
 * The one Button primitive (DESIGN.md UXR-8). The `.btn*` classes in `src/app/globals.css` are the only style
 * source for every state (hover, pressed, focus-visible, disabled, busy); this file only picks the classes.
 * Variants: `primary` (the filled button, the default when no variant is passed), `secondary`, `ghost`, `icon`,
 * `link`, `danger`, and the pattern variants `inline`, `tool`, `chip`, `cta`, `split`, `fab`, `outline`, `row`, `pill`,
 * `filter` (the bordered toolbar trigger; its count comes from the `badge` prop), `reply` (the accent Reply pill of the reply block), `inverse` (the neutral filled pill of the approved sign-in control)
 * `vote` (the Pass/Like column: `icon` draws the glyph disc over the label, `tone` picks neutral or accent; hover only scales the glyph), `logo` (the bare brand mark: no fill, no border, the `--dash-logo-launcher` box with its radius; the child is the image)
 * (DESIGN.md "Button pattern variants": use each one only where its look is the one the pattern names).
 * Sizes: `M` (the `.btn` 36px default), `S` (`.btn-sm`, 30px), `XS` (the compact Reply-size control, `.btn-xs`) and `icon24` (a 24px square icon-only control, `.btn-icon-24`).
 */
const buttonVariants = cva("btn", {
  variants: {
    variant: {
      primary: "btn-primary",
      secondary: "btn-secondary",
      ghost: "btn-ghost",
      ghostDanger: "btn-ghost btn-ghost-danger",
      icon: "btn-ghost btn-icon",
      link: "btn-link",
      linkDanger: "btn-link btn-link-danger",
      danger: "btn-destructive",
      inline: "btn-inline",
      tool: "btn-tool",
      chip: "btn-chip",
      cta: "btn-cta",
      split: "btn-split",
      fab: "btn-fab",
      outline: "btn-outline",
      row: "btn-row",
      pill: "btn-pill",
      plan: "btn-plan",
      planQuiet: "btn-plan btn-plan-quiet",
      filter: "btn-filter",
      reply: "btn-reply",
       
      accent3: "btn-reply btn-accent-3",
      accent2: "btn-accent-2",
      accentOutline: "btn-accent-outline",
       
      neutral: "btn-reply btn-neutral-fill",
      inverse: "btn-inverse",
      vote: "btn-vote",
      logo: "btn-logo",
      /** An action of the dark share panel under the X Circle picture: the icon over the label. */
      panel: "btn-panel",
      /** The Generate-reply tone chip look (a grid chip with its icon); `tone="pitch"` is the blue second accent. */
      tone: "btn-tone",
      /** A bordered choice card (Post Studio create modal): `aria-pressed` draws the accent outline; the children lay out the card. */
      option: "btn-option",
      /** The compact option card: the same choice look with tighter padding (the Post Studio create modal). */
      optionCompact: "btn-option btn-option-compact",
    },
    size: {
      M: "",
      S: "btn-sm",
       
      XS: "btn-xs",
      /** A 24px square icon-only control (the dictation stop chip). Pair with iconOnly. */
      icon24: "btn-icon-24",
      L: "btn-lg",
    },
    radius: {
      input: "",
      control: "btn-radius-control",
    },
  },
  defaultVariants: {
    variant: "primary",
    size: "M",
    radius: "input",
  },
})

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
  /** Busy state: keeps the geometry and paints the shared spinner (UXR-1). */
  loading?: boolean
  /** `filter` only: the active-count badge drawn on the trigger corner; nothing is drawn when null. */
  badge?: React.ReactNode
  /** `vote` only: the glyph drawn in the disc above the label; the disc and the glyph scale on hover (motion allowed). Absent = no disc. */
  icon?: React.ReactNode
  /** `vote`: `neutral` or `accent`. `tone` chip: `pitch` is the blue second accent (Pitch your product); neutral otherwise. */
  tone?: 'neutral' | 'accent' | 'pitch'
  /** Icon-only form: no inner padding or gap, so the centred glyph fills the variant's box. Width comes from placement. `"phone"` is the responsive form: icon-only below 640px only (the label stays in the DOM as the accessible name, visually hidden on phone). */
  iconOnly?: boolean | 'phone'
  /** A disabled Button shows the not-allowed cursor; the shared disabled look is unchanged. Used where a disabled control explains itself through a Hint. */
  notAllowed?: boolean
}

/**
 * The class list of a Button: the variant and size classes, plus the icon-only form. Button renders it and the e2e centring
 * specs build their markup from it, so a spec measures the classes the product renders.
 */
export function buttonClassName({ variant, size, radius, iconOnly = false }: { variant?: ButtonProps['variant']; size?: ButtonProps['size']; radius?: ButtonProps['radius']; iconOnly?: ButtonProps['iconOnly'] } = {}): string {
  return cn(buttonVariants({ variant, size, radius }), iconOnly === "phone" ? "btn-icon-phone" : iconOnly && "btn-icon-only")
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, radius, asChild = false, loading = false, iconOnly = false, notAllowed = false, badge, icon, tone = 'neutral', children, ...props }, ref) => {
    const Comp = asChild ? Slot : "button"
    const badged = variant === "filter" && badge != null
    const content = badged ? <>{children}<span className="btn-filter-badge" aria-hidden="true">{badge}</span></> : children
    const voteDisc = variant === "vote" && icon != null
    return (
      <Comp
        className={cn(buttonClassName({ variant, size, radius, iconOnly }), notAllowed && "btn-not-allowed", loading && "is-loading", className)}
        aria-busy={loading || undefined}
        ref={ref}
        data-tone={variant === "vote" || variant === "tone" ? tone : undefined}
        {...props}
      >
        {voteDisc ? <><span className="btn-vote-icon" aria-hidden="true">{icon}</span><span className="btn-vote-label">{content}</span></> : content}
      </Comp>
    )
  }
)
Button.displayName = "Button"

/**
 * The split button: one blue group of `split` segments. With an `arrow` it is the two-segment schedule split (label + arrow,
 * the arrow carries `data-part="arrow"`). Without one it is the one-segment mode (the solo Update): the same group, one segment
 * filling it. Disabled dims the whole group, as the composer did.
 */
type DataAttributes = { [attribute: `data-${string}`]: string | undefined }
/** One segment of a split: its Button props, and an optional tooltip (Hint) for an icon-only segment. */
type SplitSegment = ButtonProps & DataAttributes & { hint?: string }
function SplitButton({ hint, groupDisabled, ...props }: SplitSegment & { groupDisabled: boolean }) {
  const button = <Button variant="split" type="button" {...props} disabled={groupDisabled || props.disabled} />
  return hint ? <Hint label={hint}>{button}</Hint> : button
}
function ButtonSplit({ main, arrow, disabled = false, className, size = "M" }: {
  main: SplitSegment
  arrow?: SplitSegment
  disabled?: boolean
  className?: string
  /** M: the default split label (the solo Update). L: the 14px semibold schedule split. cta: the 42px split of the Post Studio chooser. */
  size?: "M" | "L" | "cta"
}) {
  return (
    <span className={cn("btn-split-group", size === "L" && "btn-split-L", size === "cta" && "btn-split-cta", className)} data-disabled={disabled ? "true" : undefined}>
      <SplitButton {...main} groupDisabled={disabled} />
      {arrow ? <SplitButton data-part="arrow" {...arrow} groupDisabled={disabled} /> : null}
    </span>
  )
}

export { Button, ButtonSplit }
