/**
 * Aktionen für einzelne Nachrichten (Antworten, Archivieren …) –
 * gemeinsam genutzt von Leseansicht und Tastenkürzeln.
 */
import { useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { MessageDetail, MessageSummary, Template } from '@kuvert/shared';
import { errorMessage } from '@/lib/api';
import { useSignatures } from '@/lib/queries';
import { remoteImageUrls } from '@/components/editor/remote-content';
import { deleteMessages, moveToRole, setFlags, toRef, type MessageRef } from './api';
import { useOwnAddresses } from './hooks';
import { buildEditInit, buildReplyInit } from './compose/build';
import { openComposer } from './compose/store';

export function useMailActions() {
  const qc = useQueryClient();
  const own = useOwnAddresses();
  const { data: signatures = [] } = useSignatures();

  return useMemo(() => {
    const guard = async (fn: () => Promise<unknown>, ok?: string) => {
      try {
        await fn();
        if (ok) toast.success(ok);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    };
    return {
      reply(detail: MessageDetail, ref: MessageRef, mode: 'reply' | 'replyAll' | 'forward', bodyHtml?: string) {
        openComposer(buildReplyInit(detail, ref, mode, own, bodyHtml));
      },
      /**
       * Nachricht als Entwurf bearbeiten. Externe Bilder werden nie pauschal freigegeben – auch nicht
       * in Entwürfen/Gesendet (der Ordner sagt nichts darüber, wer sie eingefügt hat). Der Composer
       * zeigt sie als Platzhalter mit „Externe Bilder laden“; eigene Signatur-/Vorlagenbilder gibt er frei.
       * Bei verschlüsselter Herkunft werden sie vorab entfernt (außer eigenen Bildern außerhalb von Zitaten).
       * `isDraft`: Nachricht liegt im Entwurfsordner und wird ersetzt; sonst als neue Nachricht (Original bleibt).
       */
      editDraft(detail: MessageDetail, ref: MessageRef, isDraft: boolean) {
        const ownImages = new Set<string>();
        for (const s of signatures) if (s.mode === 'html') for (const u of remoteImageUrls(s.content)) ownImages.add(u);
        for (const t of qc.getQueryData<Template[]>(['templates']) ?? []) for (const u of remoteImageUrls(t.html)) ownImages.add(u);
        const { init, removedRemote } = buildEditInit(detail, ref, ownImages, { isDraft });
        openComposer(init);
        if (removedRemote)
          toast.info('Externe Bilder wurden entfernt', {
            description: 'In verschlüsselten Nachrichten werden externe Inhalte grundsätzlich nicht geladen (EFAIL-Schutz).',
          });
      },
      archive: (refs: MessageRef[]) => guard(() => moveToRole(qc, refs, 'archive'), refs.length > 1 ? `${refs.length} Nachrichten archiviert` : 'Archiviert'),
      spam: (refs: MessageRef[]) => guard(() => moveToRole(qc, refs, 'junk'), 'Als Spam verschoben'),
      notSpam: (refs: MessageRef[]) => guard(() => moveToRole(qc, refs, 'inbox'), 'In den Posteingang verschoben'),
      remove: (refs: MessageRef[], permanent?: boolean) => guard(() => deleteMessages(qc, refs, permanent), permanent ? 'Endgültig gelöscht' : 'Gelöscht'),
      toggleFlag: (msgs: MessageSummary[]) => guard(() => setFlags(qc, msgs.map(toRef), { flagged: !msgs.every((m) => m.flagged) })),
      toggleSeen: (msgs: MessageSummary[]) => {
        const seen = !msgs.every((m) => m.seen);
        return guard(() => setFlags(qc, msgs.map(toRef), { seen }, msgs));
      },
      markSeen: (m: MessageSummary) => guard(() => setFlags(qc, [toRef(m)], { seen: true }, [m])),
    };
  }, [qc, own, signatures]);
}
