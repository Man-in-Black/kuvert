/**
 * Rückfrage, bevor Inhalte verschlüsselter Nachrichten an den KI-Dienst gehen.
 *
 * Der Server bezieht verschlüsselte Nachrichten von sich aus nicht in die KI ein (Postfachsuche im
 * KI-Chat, s. server/src/modules/ai/chat.ts). Im Client liegt der Inhalt bereits entschlüsselt vor –
 * ihn an den KI-Dienst zu geben, entscheidet der Benutzer daher ausdrücklich.
 */
import { useRef } from 'react';
import { useConfirm } from '@/components/ui';

export function useEncryptedAiGuard() {
  const { confirm, dialog } = useConfirm();
  /** Bestätigung gilt für diese Ansicht (dieselbe Nachricht bzw. Unterhaltung): 1 = KI-Dienst, 2 = auch Chat-Verlauf */
  const accepted = useRef(0);

  /**
   * true = fortfahren. `encrypted`: Inhalt stammt aus einer verschlüsselten Nachricht;
   * `stored`: Inhalt wird zusätzlich im KI-Chat-Verlauf auf dem Server gespeichert.
   */
  const allow = async (encrypted: boolean, opts: { stored?: boolean } = {}): Promise<boolean> => {
    const level = opts.stored ? 2 : 1;
    if (!encrypted || accepted.current >= level) return true;
    const ok = await confirm(
      <>
        Der Inhalt stammt aus einer <strong>verschlüsselten</strong> Nachricht. Für die KI-Funktion wird er{' '}
        <strong>entschlüsselt an den KI-Dienst</strong> übertragen
        {opts.stored ? ' und im Verlauf des KI-Chats auf dem Server gespeichert' : ''} – die Verschlüsselung schützt ihn dort nicht mehr.
        <br />
        Trotzdem fortfahren?
      </>,
      { danger: true },
    );
    if (ok) accepted.current = level;
    return ok;
  };

  return { allow, dialog };
}
