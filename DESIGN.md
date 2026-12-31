# Design rules

The code is the source of truth. If this file differs from the file it names, the code wins, and this file needs an update.

## Shared components

- Reuse a component from [src/components/ui](src/components/ui) before you write a new one.
- Each element has one shared component. If two screens draw the same thing, move it into the shared folder instead of copying its markup.
- Button looks live in the `.btn` classes in [globals.css](src/app/globals.css). Change them there, not in each caller.

## Button pattern variants

[Button](src/components/ui/button.tsx) is the only button primitive. Pick a variant from its `buttonVariants` list. The pattern variants below have a fixed look, so use each one only where that look is the one its name describes.

| Variant | Use |
| --- | --- |
| `primary` | The default filled button. |
| `secondary`, `ghost`, `link`, `danger` | Standard secondary, quiet, text-link and destructive buttons. |
| `icon` | A ghost button that holds only an icon. Pair it with `iconOnly`. |
| `filter` | A bordered toolbar trigger. Pass a count to `badge`. |
| `reply` | The accent Reply pill in a reply block. |
| `vote` | A Pass or Like column. Pass `icon` for the glyph disc and `tone` for `neutral` or `accent`. |
| `logo` | The bare brand mark: no fill, no border. The child is the image. |
| `tone` | A chip with an icon for a generation tone. `tone="pitch"` gives the second accent. |
| `option`, `optionCompact` | A bordered choice card. `aria-pressed` draws the accent outline. |
| `inverse` | The neutral filled pill. |
| `panel` | An action of the dark share panel under the X Circle picture: the icon over the label. |
| `split` | A segment of a split button. Build it with `ButtonSplit`. |

Sizes: `S`, `M` (default), `XS`, `L`, and `icon24` for a 24px square icon-only control. `iconOnly="phone"` shows the icon only below the phone breakpoint.

For the other pattern variants (`inline`, `tool`, `chip`, `cta`, `fab`, `outline`, `row`, `pill`, `plan`, `planQuiet`, `accent2`, `accent3`, `accentOutline`, `neutral`), read the matching `.btn-*` rule in [globals.css](src/app/globals.css) before you use one.

## Field trigger

[FieldTrigger](src/components/ui/field-trigger.tsx) is a collapsed field. It looks like an input and is a real button. Its children are the placeholder. Use it when a click or focus should open the full field, and set its width and margin in the parent.

```tsx
<FieldTrigger onClick={openField}>Placeholder text</FieldTrigger>
```

## Tokens

- Use the custom properties in [globals.css](src/app/globals.css). Do not write raw colors or pixel values in component styles when a token covers them.
- Colors: `--bg`, `--surface`, `--surface-2`, `--border`, `--text`, `--muted`, `--accent-solid`, `--error`, `--warning` and `--success`.
- Shape and spacing: `--r-card`, `--r-control`, `--r-input`, `--r-pill`, `--space-card`, `--space-gap` and `--touch-target`.
- Motion: `--t-fast` for hover and focus changes.
- Public pages (`.land-page`) map their colors to the `--public-*` roles in the same file.
- Every public page stands in [PublicFrame](src/components/public/public-frame.tsx). [Its stylesheet](src/components/public/public-frame.module.css) holds the headings, buttons and spacing they share. A page with smaller headings sets `--heading-size`.

## Themes

- There are light and dark themes, plus a system option. The choice is stored in the `postmine-theme` cookie. [src/lib/app-theme.ts](src/lib/app-theme.ts) reads it, and [ThemeProvider](src/components/app/theme-provider.tsx) applies it.
- Give each new color a token with a `light-dark()` pair in [globals.css](src/app/globals.css), so both themes come from one value. Do not add a dark-only override inside a component.
- Check every new surface in both themes.

## Responsive

- The phone breakpoint is `(max-width: 639px)`. In TypeScript, use `MOBILE_QUERY` from [mobile-query.ts](src/components/ui/mobile-query.ts). In CSS, use the same 639px value.
- Public pages use the `.wrap` container from [globals.css](src/app/globals.css), through [PublicContainer](src/components/ui/public-container.tsx).
- Make tap targets on phone at least `--touch-target` tall.
- Gate motion with `prefers-reduced-motion`, and give the reduced case a static state.
