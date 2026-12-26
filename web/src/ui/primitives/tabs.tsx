import * as TabsPrimitive from '@radix-ui/react-tabs';
import type { ComponentProps } from 'react';
import { cn } from './cn';

export const Tabs = TabsPrimitive.Root;

// Shared by secondary tabs and mutually exclusive button groups.
export const segmentedList =
  'flex w-fit max-w-full items-center gap-0 overflow-x-auto rounded-md bg-surface shadow-card ring-1 ring-edge';
export const segmentedItem =
  'h-11 shrink-0 rounded-md border-0 px-3 text-sm text-fg-muted hover:text-fg aria-pressed:bg-accent-subtle aria-pressed:text-accent-strong aria-pressed:font-medium data-[state=active]:bg-accent-subtle data-[state=active]:text-accent-strong sm:h-[34px]';

/** Underlined tabs on a hairline (DESIGN.md §0: no boxed chrome). */
export function TabsList({ className, ...props }: ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn(
        // Scrolls sideways when the tabs don't fit (phones); the hairline is an
        // inset shadow so the active tab's underline still sits on it.
        'flex items-center gap-[22px] overflow-x-auto overflow-y-hidden shadow-[inset_0_-1px_0_var(--rb-color-border)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        className,
      )}
      {...props}
    />
  );
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        'inline-flex h-11 min-w-11 shrink-0 items-center justify-center border-b-2 whitespace-nowrap border-transparent text-base data-[state=active]:font-medium text-fg-muted hover:text-fg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:pointer-events-none disabled:bg-surface-raised disabled:text-fg-muted disabled:shadow-none data-[state=active]:border-accent data-[state=active]:text-fg sm:h-9 sm:min-w-0',
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({ className, ...props }: ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn('pt-4 focus-visible:outline-2 focus-visible:outline-accent', className)}
      {...props}
    />
  );
}
