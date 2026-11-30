/**
 * Empfängerzeile im Verfassen (An/Cc/Bcc). Bei vielen Empfängern eingeklappt zu einer Zeile
 * („Anna, Ben, Carla und 9 weitere“), damit der Editor Platz behält; ausgeklappt höchstens
 * einige Zeilen hoch (scrollt). Verlässt der Fokus die Zeile Richtung Betreff/Text, klappt sie
 * wieder ein.
 */
import { useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { EmailAddress } from '@kuvert/shared';
import { AddressInput } from '@/components/AddressInput';

/** Ab so vielen Empfängern wird eingeklappt */
const COLLAPSE_FROM = 4;
const PREVIEW = 3;

const short = (a: EmailAddress) => a.name?.trim() || a.address;

export function RecipientRow({
  label,
  value,
  onChange,
  autoFocus,
  trailing,
}: {
  label: string;
  value: EmailAddress[];
  onChange: (v: EmailAddress[]) => void;
  autoFocus?: boolean;
  trailing?: ReactNode;
}) {
  const many = value.length >= COLLAPSE_FROM;
  // Beim Öffnen mit vielen Empfängern (Antworten an alle, Entwurf) eingeklappt starten
  const [expanded, setExpanded] = useState(() => !many);
  const rowRef = useRef<HTMLDivElement>(null);
  const collapsed = many && !expanded;

  const expand = () => {
    setExpanded(true);
    // Nach dem Rendern ins Eingabefeld (neue Adresse anhängen)
    requestAnimationFrame(() => rowRef.current?.querySelector<HTMLInputElement>('input')?.focus());
  };

  return (
    <div
      ref={rowRef}
      className="flex items-start gap-2 border-b border-border/60"
      onBlur={(e) => {
        // Nur einklappen, wenn der Fokus woanders ins Formular wandert (nicht in Vorschläge per Portal o. Ä.)
        const to = e.relatedTarget as Node | null;
        if (!many || !to || e.currentTarget.contains(to)) return;
        if (e.currentTarget.closest('[data-composer-root]')?.contains(to)) setExpanded(false);
      }}
    >
      <span className="w-12 shrink-0 pt-2.5 text-xs text-muted">{label}</span>
      {collapsed ? (
        <button
          type="button"
          onClick={expand}
          className="flex h-9 min-w-0 flex-1 items-center gap-1.5 px-1 text-left text-sm hover:text-primary"
          title={value.map((a) => a.address).join(', ')}
        >
          <span className="min-w-0 truncate">{value.slice(0, PREVIEW).map(short).join(', ')}</span>
          <span className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-xs text-muted">+{value.length - PREVIEW} weitere</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" />
        </button>
      ) : (
        <div className="max-h-[7.5rem] min-w-0 flex-1 overflow-y-auto">
          <AddressInput value={value} onChange={onChange} autoFocus={autoFocus} className="min-w-0" />
        </div>
      )}
      {(many || trailing) && (
        <div className="flex shrink-0 gap-1 pt-2 text-xs text-muted pointer-coarse:gap-0 pointer-coarse:pt-0.5 pointer-coarse:text-sm [&>button]:pointer-coarse:px-2.5 [&>button]:pointer-coarse:py-2">
          {many && expanded && (
            <button type="button" className="hover:text-fg" onClick={() => setExpanded(false)} title="Empfänger einklappen" aria-label={`${label} einklappen`}>
              <ChevronUp className="h-3.5 w-3.5" />
            </button>
          )}
          {trailing}
        </div>
      )}
    </div>
  );
}
