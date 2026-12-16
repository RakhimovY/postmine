# Design rules

These rules apply to every screen. The code is the source of truth. If a value here differs from the file it names, the file wins, and this file needs an update.

## Shared components

- Reuse a component from [src/components/ui](src/components/ui) before you write a new one. The main ones are:
  - [Button](src/components/ui/button.tsx): the one button primitive. Pick a variant instead of styling a button inline.
  - [Input](src/components/ui/input.tsx) and [Textarea](src/components/ui/textarea.tsx).
  - [Switch](src/components/ui/switch.tsx) and [Segmented toggle](src/components/ui/segmented-toggle.tsx).
  - [Modal](src/components/ui/modal.tsx) and [Popover](src/components/ui/popover.tsx).
  - [Tooltip](src/components/ui/tooltip.tsx), [Skeleton](src/components/ui/skeleton.tsx) and [Empty state](src/components/ui/empty-state.tsx).
  - [Public container](src/components/ui/public-container.tsx) for the width of public pages.
- One element has one shared component. If two screens draw the same thing, move it into the shared folder instead of copying its markup.
- Button looks live in the `.btn` classes in [globals.css](src/app/globals.css). Change them there, not in each caller.

## Tokens

- Use the custom properties defined in [globals.css](src/app/globals.css). Do not write raw colors or pixel values in component styles when a token covers them.
- Colors: `--bg`, `--surface`, `--surface-2`, `--border`, `--text`, `--muted`, `--accent-solid`, `--error`, `--warning` and `--success`.
- Shape and spacing: `--r-card` (10px), `--r-control` (12px), `--r-input` (8px), `--r-pill`, `--space-card` (20px), `--space-gap` (12px) and `--touch-target` (44px).
- Motion: `--t-fast` (150ms) for hover and focus changes.
- Public pages (`.land-page`) map their colors to the `--public-*` roles in the same file.

## Themes

- There are two themes, light and dark, and a system option. The choice is stored in the `postmine-theme` cookie. [src/lib/app-theme.ts](src/lib/app-theme.ts) reads it, and [ThemeProvider](src/components/app/theme-provider.tsx) applies it.
- Give each new color a token with a `light-dark()` pair in [globals.css](src/app/globals.css). Both themes then come from one value. Do not add a dark-only override inside a component.
- Check every new surface in both themes.

## Responsive

- The phone breakpoint is `(max-width: 639px)`. In TypeScript, use `MOBILE_QUERY` from [mobile-query.ts](src/components/ui/mobile-query.ts). In CSS, use the same 639px value.
- Public pages use the `.wrap` container: 1120px maximum width and 24px side padding, or 18px on phone. [Public container](src/components/ui/public-container.tsx) applies it.
- Make tap targets on phone at least `--touch-target` tall.
- Gate motion with `prefers-reduced-motion`, and give the reduced case a static state.
