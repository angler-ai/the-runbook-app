import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from './cn';

export const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-[7px] rounded-md text-base font-medium whitespace-nowrap transition-colors duration-[120ms] select-none active:translate-y-px focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:pointer-events-none disabled:bg-surface-raised disabled:text-fg-muted disabled:shadow-none [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        primary:
          'bg-accent text-accent-fg shadow-card hover:bg-accent-hover hover:text-accent-hover-fg',
        secondary: 'border border-edge bg-surface text-fg shadow-card hover:bg-hover',
        ghost: 'text-fg-muted hover:bg-hover hover:text-fg',
        // Destructive actions always go through a confirmation dialog (DESIGN.md §4).
        destructive: 'bg-danger text-danger-fg hover:bg-danger-text',
        link: 'text-accent underline-offset-4 hover:text-accent-strong hover:underline',
      },
      // 44px touch targets on small screens, 34px from `sm` up (DESIGN.md §4–5).
      size: {
        default: 'h-11 px-[13px] sm:h-[34px]',
        sm: 'h-11 px-2.5 text-sm sm:h-7',
        icon: 'size-11 sm:size-[34px]',
        // A link-style button inside text or a table cell: no box of its own.
        inline: 'h-auto p-0',
      },
    },
    compoundVariants: [{ variant: 'secondary', size: 'icon', className: 'border-border-input' }],
    defaultVariants: { variant: 'primary', size: 'default' },
  },
);

export type ButtonProps = ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    /** Render the child element (for example a link) with button styling. */
    asChild?: boolean;
  };

export function Button({ className, variant, size, asChild = false, type, ...props }: ButtonProps) {
  const Comp = asChild ? Slot : 'button';
  return (
    <Comp
      data-slot="button"
      // Plain buttons never submit a form by accident.
      type={asChild ? type : (type ?? 'button')}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
