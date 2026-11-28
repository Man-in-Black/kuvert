/**
 * Abzeichen „Gast“ für Personen, die ihren Namen selbst wählen (Gastkonten im Chat, Gäste im Anruf).
 * Steht immer VOR dem Namen – ein angehängtes „(Gast)“ ließe sich durch einen langen Namen aus dem sichtbaren
 * (abgeschnittenen) Bereich schieben.
 *
 * Eigene Datei ohne LiveKit-Abhängigkeit: features/meet/names.tsx zieht @livekit/components-react nach sich –
 * ein Import von dort würde den Chat (ChatPage/ChatPanel) um rund 670 kB LiveKit-Code vergrößern.
 * Optik identisch mit GuestBadge in features/meet/names.tsx.
 */
import { cn } from '@/lib/utils';

export function GuestBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded bg-warning/25 px-1 py-px text-[10px] font-semibold uppercase leading-none tracking-wide text-warning',
        className,
      )}
      title="Gast – Name selbst gewählt, nicht überprüft"
    >
      Gast
    </span>
  );
}
