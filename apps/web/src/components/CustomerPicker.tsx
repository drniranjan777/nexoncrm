import { useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as Popover from '@radix-ui/react-popover';
import { ChevronDown, Search, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useDebounced, type CustomerOption } from '@/lib/hooks';
import { cn } from '@/lib/utils';
import { Spinner } from './ui';

const label = (c: CustomerOption) => c.company ?? c.name;
const detail = (c: CustomerOption) => [c.company && c.company !== c.name ? c.name : null, c.gstin, c.code].filter(Boolean).join(' · ');

/**
 * Customer field that searches the whole customer list on the server as you type (name, company, GSTIN, email,
 * phone or code). A plain <select> only ever held the first 50 customers, so newer ones could not be picked.
 */
export function CustomerPicker({ value, onChange, placeholder = 'Search customers', clearable = false, disabled, className, 'aria-label': ariaLabel = 'Customer' }: {
  value: string;
  onChange: (id: string, customer?: CustomerOption) => void;
  placeholder?: string;
  /** Show a clear button (for optional fields). */
  clearable?: boolean;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const dq = useDebounced(q.trim(), 250);

  const results = useQuery({
    queryKey: ['customers-options', dq],
    queryFn: () => api.get<CustomerOption[]>('/customers/options', { q: dq }),
    enabled: open,
    staleTime: 30_000,
    placeholderData: (prev) => prev,
  });
  const selected = useQuery({
    queryKey: ['customers-options', 'id', value],
    queryFn: () => api.get<CustomerOption[]>('/customers/options', { id: value }).then((r) => r[0] ?? null),
    enabled: !!value,
    staleTime: 60_000,
  });
  const items = results.data ?? [];

  const pick = (c: CustomerOption) => {
    onChange(c.id, c);
    setOpen(false);
    setQ('');
    input.current?.blur();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((i) => Math.min(i + 1, items.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter' && open && items[active]) { e.preventDefault(); pick(items[active]); }
    else if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); setQ(''); }
  };

  const shown = open ? q : selected.data ? label(selected.data) : '';
  return (
    <Popover.Root open={open && !disabled} onOpenChange={(o) => { setOpen(o); if (!o) setQ(''); }}>
      <Popover.Anchor asChild>
        <div className={cn('relative', className)}>
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
          <input
            ref={input}
            role="combobox"
            aria-label={ariaLabel}
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            disabled={disabled}
            value={shown}
            placeholder={selected.data ? label(selected.data) : placeholder}
            onChange={(e) => { setQ(e.target.value); setActive(0); setOpen(true); }}
            onFocus={() => { setOpen(true); setActive(0); }}
            onClick={() => setOpen(true)} // reopens after Esc, when the field still has focus
            onKeyDown={onKeyDown}
            className="h-9 w-full rounded-lg border border-line bg-surface pl-9 pr-14 text-sm text-ink shadow-xs placeholder:text-slate-500 focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-100 disabled:bg-slate-50 disabled:text-muted"
          />
          <span className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
            {clearable && value && !disabled && (
              <button type="button" aria-label="Clear customer" onClick={() => onChange('')} className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-ink"><X className="size-3.5" /></button>
            )}
            <ChevronDown className="pointer-events-none size-4 text-slate-400" />
          </span>
        </div>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={4} collisionPadding={8}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => { if (input.current?.contains(e.target as Node)) e.preventDefault(); }}
          className="z-[60] max-h-72 w-[var(--radix-popover-trigger-width)] min-w-72 overflow-y-auto rounded-xl border border-line bg-surface p-1 shadow-lg">
          {results.isLoading ? <div className="flex justify-center p-4"><Spinner /></div>
            : !items.length ? <p className="p-4 text-center text-sm text-muted">{dq ? `No customers match “${dq}”` : 'No customers yet'}</p>
            : (
              <ul id={listId} role="listbox" aria-label="Customers">
                {items.map((c, i) => (
                  <li key={c.id} role="option" aria-selected={c.id === value}
                    // Keep focus in the input (inside a dialog the focus trap would otherwise swallow the click).
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(c)}
                    onMouseEnter={() => setActive(i)}
                    className={cn('cursor-pointer rounded-lg px-3 py-2', i === active && 'bg-slate-100', c.id === value && 'font-medium')}>
                    <span className="block truncate text-sm text-ink">{label(c)}</span>
                    {detail(c) && <span className="block truncate text-xs text-muted">{detail(c)}</span>}
                  </li>
                ))}
                {items.length >= 50 && <li className="px-3 py-1.5 text-xs text-muted">Showing the first 50 — type to narrow down.</li>}
              </ul>
            )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
