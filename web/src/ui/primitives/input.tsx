import type { ComponentProps } from 'react';
import { cn } from './cn';

export const fieldClasses =
  'w-full min-w-0 rounded-md border border-edge bg-surface px-3 text-base font-normal text-fg shadow-card placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:cursor-not-allowed disabled:bg-surface-raised disabled:text-fg-muted disabled:shadow-none aria-invalid:border-danger';

export const nativeSelectClasses = fieldClasses + ' h-11 max-w-full truncate sm:h-[34px]';

export function Input({ className, type = 'text', ...props }: ComponentProps<'input'>) {
  return (
    <input
      data-slot="input"
      type={type}
      className={cn(fieldClasses, 'h-11 sm:h-[34px]', className)}
      {...props}
    />
  );
}
