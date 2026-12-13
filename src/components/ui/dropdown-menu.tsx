"use client"

import * as React from "react"
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu"
import { Check, Circle } from "lucide-react"

import { cn } from "@/lib/utils"

const DropdownMenu = DropdownMenuPrimitive.Root

const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger

const DropdownMenuGroup = DropdownMenuPrimitive.Group

const DropdownMenuPortal = DropdownMenuPrimitive.Portal

const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup

const DropdownMenuRadioItem = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.RadioItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem>
>(({ className, children, ...props }, ref) => (
  <DropdownMenuPrimitive.RadioItem
    ref={ref}
    className={cn(
      "relative flex cursor-default select-none items-center rounded-sm py-1.5 pl-8 pr-2 text-sm outline-none transition-colors focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
      className
    )}
    {...props}
  >
    <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
      <DropdownMenuPrimitive.ItemIndicator>
        <Circle className="h-2 w-2 fill-current" />
      </DropdownMenuPrimitive.ItemIndicator>
    </span>
    {children}
  </DropdownMenuPrimitive.RadioItem>
))
DropdownMenuRadioItem.displayName = DropdownMenuPrimitive.RadioItem.displayName

const DropdownMenuLabel = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> & {
    inset?: boolean
  }
>(({ className, inset, ...props }, ref) => (
  <DropdownMenuPrimitive.Label
    ref={ref}
    className={cn(
      "px-2 py-1.5 text-sm font-semibold",
      inset && "pl-8",
      className
    )}
    {...props}
  />
))
DropdownMenuLabel.displayName = DropdownMenuPrimitive.Label.displayName

export type ActionMenuItem = {
  id: string
  label: string
  /** A muted second line (the account row's @handle). */
  description?: string
  icon?: React.ReactNode
  /** A navigation row: rendered as a link instead of running `onSelect`. */
  href?: string
  onSelect?: () => void
   
  checked?: boolean
  onCheckedChange?: (checked: boolean) => void
  tone?: "default" | "danger" | "accent"
  /** The highlighted identity row at the head of an account menu. */
  emphasis?: boolean
  disabled?: boolean
  /** Draws a hairline above this row. */
  separatorBefore?: boolean
  /** A small uppercase group label above this row (after any separator). */
  sectionLabel?: string
}

/** A non-action menu group, e.g. the profile theme radio items. */
export type ActionMenuEntry = ActionMenuItem | { id: string; content: React.ReactNode }



function ActionMenu({
  trigger,
  items,
  side = "bottom",
  align = "end",
  open,
  onOpenChange,
  className,
}: {
  trigger: React.ReactElement
  items: readonly ActionMenuEntry[]
  side?: "top" | "right" | "bottom" | "left"
  align?: "start" | "center" | "end"
  open?: boolean
  onOpenChange?: (open: boolean) => void
  className?: string
}) {
  return (
    <DropdownMenuPrimitive.Root open={open} onOpenChange={onOpenChange} modal={false}>
      <DropdownMenuPrimitive.Trigger asChild>{trigger}</DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={8}
          className={cn("pm-menu", className)}
        >
          {items.map((item) => {
            if ("content" in item) return <React.Fragment key={item.id}>{item.content}</React.Fragment>
            if (item.onCheckedChange) {
              return (
                <React.Fragment key={item.id}>
                  {item.separatorBefore ? <DropdownMenuPrimitive.Separator className="pm-menu-separator" /> : null}
                  <DropdownMenuPrimitive.CheckboxItem
                    className="pm-menu-item"
                    checked={Boolean(item.checked)}
                    disabled={item.disabled}
                    onCheckedChange={item.onCheckedChange}
                    onSelect={(event) => event.preventDefault()}
                  >
                    {item.icon ? <span className="pm-menu-icon" aria-hidden="true">{item.icon}</span> : null}
                    <span className="pm-menu-text">
                      <span className="pm-menu-label">{item.label}</span>
                    </span>
                    <DropdownMenuPrimitive.ItemIndicator className="pm-menu-check">
                      <Check size={14} aria-hidden="true" />
                    </DropdownMenuPrimitive.ItemIndicator>
                  </DropdownMenuPrimitive.CheckboxItem>
                </React.Fragment>
              )
            }
            const body = (
              <>
                {item.icon ? <span className="pm-menu-icon" aria-hidden="true">{item.icon}</span> : null}
                <span className="pm-menu-text">
                  <span className="pm-menu-label">{item.label}</span>
                  {item.description ? <span className="pm-menu-description">{item.description}</span> : null}
                </span>
              </>
            )
            return (
              <React.Fragment key={item.id}>
                {item.separatorBefore ? <DropdownMenuPrimitive.Separator className="pm-menu-separator" /> : null}
                {item.sectionLabel ? <DropdownMenuPrimitive.Label className="pm-menu-section">{item.sectionLabel}</DropdownMenuPrimitive.Label> : null}
                <DropdownMenuPrimitive.Item
                  asChild={Boolean(item.href)}
                  className="pm-menu-item"
                  data-tone={item.tone && item.tone !== "default" ? item.tone : undefined}
                  data-emphasis={item.emphasis || undefined}
                  disabled={item.disabled}
                  onSelect={item.onSelect}
                >
                  {item.href ? <a href={item.href}>{body}</a> : body}
                </DropdownMenuPrimitive.Item>
              </React.Fragment>
            )
          })}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  )
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuRadioItem,
  DropdownMenuLabel,
  DropdownMenuGroup,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  ActionMenu,
}
