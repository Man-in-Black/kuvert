/**
 * Namen im Anruf: Gäste (ohne Konto, Identität guest:…) und Gastkonten (metadata.guestAccount) wählen ihren
 * Namen selbst. Damit sich niemand per Name als Kollegin oder Kollege ausgeben kann, steht die Markierung
 * „Gast“ als eigenes Abzeichen VOR dem Namen – ein angehängtes „(Gast)“ ließe sich durch einen langen Namen
 * aus dem sichtbaren (abgeschnittenen) Bereich schieben. Identität und Metadaten legt der Server im Token fest.
 */
import { cleanDisplayName } from '@kuvert/shared';
import { useParticipantInfo } from '@livekit/components-react';
import type { Participant } from 'livekit-client';
import { cn } from '@/lib/utils';

export const GUEST_PREFIX = 'guest:';

/** Gast ohne Konto bzw. Gastkonto? (beides aus dem vom Server ausgestellten Token) */
export function isGuestParticipant(p: { identity: string; metadata?: string }): boolean {
  if (p.identity.startsWith(GUEST_PREFIX)) return true;
  try {
    const meta = p.metadata ? (JSON.parse(p.metadata) as { guest?: unknown; guestAccount?: unknown } | null) : null;
    return meta?.guest === true || meta?.guestAccount === true;
  } catch {
    return false; // keine bzw. fremde Metadaten
  }
}

/** Anzeigename ohne das vom Server angehängte „(Gast)“ (das zeigt das Abzeichen) und ohne unsichtbare Zeichen */
export function plainName(name: string | undefined, fallback: string): string {
  return cleanDisplayName((name ?? '').replace(/\s*\(Gast\)\s*$/, '')) || fallback;
}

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

/** Name mit vorangestelltem Gast-Abzeichen; der Name selbst wird bei Platzmangel abgeschnitten, das Abzeichen nicht */
export function PersonName({ name, guest, className }: { name: string; guest: boolean; className?: string }) {
  return (
    <span className={cn('inline-flex min-w-0 max-w-full items-center gap-1', className)}>
      {guest && <GuestBadge />}
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}

/** Name eines LiveKit-Teilnehmers (z. B. in Kacheln) – aktualisiert sich bei Namensänderungen */
export function ParticipantLabel({ participant, suffix }: { participant: Participant; suffix?: string }) {
  const { identity, name, metadata } = useParticipantInfo({ participant });
  const guest = isGuestParticipant({ identity: identity ?? participant.identity, metadata });
  return (
    <PersonName
      guest={guest}
      name={`${plainName(name, identity ?? participant.identity)}${suffix ?? ''}`}
      className="lk-participant-name"
    />
  );
}
