"use client"

import * as React from "react"
import * as TooltipPrimitive from "@radix-ui/react-tooltip"

import { cn } from "@/lib/utils"
import { OVERLAY_EDGE_PADDING } from "./overlay-edge"

const TooltipProvider = TooltipPrimitive.Provider

const Tooltip = TooltipPrimitive.Root

const TooltipTrigger = TooltipPrimitive.Trigger

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, collisionPadding = OVERLAY_EDGE_PADDING, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      className={cn(
        "z-50 overflow-hidden rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 origin-[--radix-tooltip-content-transform-origin]",
        className
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
))
TooltipContent.displayName = TooltipPrimitive.Content.displayName

 
export const HINT_DELAY_MS = 300
const HINT_SKIP_MS = 200



const Hint = React.forwardRef<
  HTMLElement,
  {
    label: string
    side?: "top" | "right" | "bottom" | "left"
    align?: "start" | "center" | "end"
    disabled?: boolean
    toggle?: boolean
    /** Held open by the caller (a long-press on touch); hover and focus still work as before. */
    forceOpen?: boolean
    children: React.ReactElement
     
    container?: HTMLElement
  } & Omit<React.HTMLAttributes<HTMLElement>, "children">
>(function Hint({ label, side = "top", align = "center", disabled = false, toggle = false, forceOpen = false, children, onClick, container, ...triggerProps }, ref) {
  const [open, setOpen] = React.useState(false)
  const pinned = React.useRef(false)
  const triggerEl = React.useRef<HTMLButtonElement | null>(null)
  const setTrigger = React.useCallback((node: HTMLButtonElement | null) => {
    triggerEl.current = node
    if (typeof ref === "function") ref(node)
    else if (ref) ref.current = node
  }, [ref])
  React.useEffect(() => {
    if (disabled) {
      pinned.current = false
      setOpen(false)
    }
  }, [disabled])
  // Radix closes on pointer-down and on leave; a pinned toggletip ignores those, only the trigger click,
  // an outside press or Escape unpins it.
  const handleOpenChange = (next: boolean) => {
    if (disabled) return setOpen(false)
    if (next) return setOpen(true)
    if (!pinned.current) setOpen(false)
  }
  const handleClick = (event: React.MouseEvent<HTMLElement>) => {
    onClick?.(event)
    if (!toggle || disabled) return
    pinned.current = !pinned.current
    setOpen(pinned.current)
  }
  return (
    <TooltipPrimitive.Provider delayDuration={HINT_DELAY_MS} skipDelayDuration={HINT_SKIP_MS}>
      <TooltipPrimitive.Root open={!disabled && (open || forceOpen)} onOpenChange={handleOpenChange}>
        <TooltipPrimitive.Trigger asChild ref={setTrigger} onClick={handleClick} {...triggerProps}>{children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal container={container}>
          <TooltipPrimitive.Content
            side={side}
            align={align}
            sideOffset={6}
            collisionPadding={OVERLAY_EDGE_PADDING}
            className="pm-hint"
            onPointerDownOutside={toggle ? (event) => {
              if (triggerEl.current?.contains(event.detail.originalEvent.target as Node)) {
                event.preventDefault()
                return
              }
              pinned.current = false
            } : undefined}
            onEscapeKeyDown={toggle ? () => { pinned.current = false } : undefined}
          >
            {label}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  )
})

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider, Hint }
