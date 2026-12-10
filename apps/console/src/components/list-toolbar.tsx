import type { ComponentProps, ReactNode } from 'react';

export function ListToolbar({
  children,
  count,
  ...props
}: ComponentProps<'div'> & { count?: ReactNode }) {
  return (
    <div className="list-toolbar" {...props}>
      {children}
      {count !== undefined && <span role="status">{count}</span>}
    </div>
  );
}
