/**
 * Versand inkl. "Rückgängig"-Toast und Wiederherstellung abgebrochener Nachrichten.
 */
import { toast } from 'sonner';
import { format } from 'date-fns';
import { de } from 'date-fns/locale';
import type { OutgoingMessage, SendResult } from '@kuvert/shared';
import { api, errorMessage } from '@/lib/api';
import { pathId } from '../api';
import { stripRemoteContent } from '../sanitize';
import { openComposer, type ComposerAttachment, type ComposerInit } from './store';
import { handOverSend } from './window';

/** Von diesem Tab ausgelöste Versandaufträge (für SSE-Rückmeldungen) */
export const pendingJobs = new Map<string, { accountId: string; subject: string }>();

let keyCounter = 0;
const akey = () => `a${Date.now()}-${keyCounter++}`;

/**
 * Abgebrochene bzw. zurückgeholte Nachricht wieder in den Editor bringen; Inline-Anhänge (cid) werden
 * wieder zu Editor-Bildern.
 *
 * Verschlüsselte Herkunft (encryptedSource, vom Composer mitgegeben und vom Server unverändert
 * gespeichert) bzw. aktive Verschlüsselung bleibt erhalten: Der Composer fragt dann vor unverschlüsseltem
 * Senden nach, speichert keinen Klartext-Entwurf und lädt keine externen Bilder. Externe Inhalte werden
 * vorab entfernt (EFAIL) – beim Senden hat restoreBlockedImages die blockierten Adressen wieder eingesetzt.
 */
export function restoreInit(accountId: string, message: OutgoingMessage): ComposerInit {
  const encrypted = !!message.encryptedSource || !!message.smime?.encrypt;
  let html = message.html ?? '';
  if (encrypted && html) html = stripRemoteContent(html).html;
  const attachments: ComposerAttachment[] = [];
  for (const a of message.attachments ?? []) {
    if (a.inline && a.contentId && html.includes(`cid:${a.contentId}`)) {
      const src = a.uploadId ? `/api/uploads/${pathId(a.uploadId)}?inline=1` : a.contentBase64 ? `data:${a.contentType ?? 'image/png'};base64,${a.contentBase64}` : '';
      if (src) {
        html = html.split(`cid:${a.contentId}`).join(src);
        continue;
      }
    }
    attachments.push({ ...a, key: akey() });
  }
  return {
    mode: 'new',
    accountId,
    identityAddress: message.from?.address,
    message: { ...message, html, attachments: undefined, sendAt: undefined, encryptedSource: undefined },
    attachments,
    skipSignature: true,
    encryptedSource: encrypted || undefined,
  };
}

/** Bis wann ein Verfassen-Popup nach dem Senden offen bleiben soll (eigener Rückgängig-Toast) */
let lingerUntil = 0;
export const lingerMs = () => Math.max(0, lingerUntil - Date.now());

export async function sendMessage(accountId: string, message: OutgoingMessage, undoSeconds: number): Promise<SendResult> {
  const res = await api<SendResult>(`/mail/accounts/${pathId(accountId)}/send`, { method: 'POST', body: { message } });
  const subject = message.subject || '(ohne Betreff)';
  // Im Popup übernimmt das Hauptfenster die Meldung, weil sich das Popup gleich schließt
  if (!handOverSend(accountId, subject, res)) announceSend(accountId, subject, res);
  return res;
}

/** Rückmeldung zum Versand: Erfolg, „Rückgängig“-Toast oder geplanter Zeitpunkt */
export function announceSend(accountId: string, subject: string, res: SendResult) {
  lingerUntil = Math.max(lingerUntil, Date.now() + 2500);
  if (res.status === 'sent') {
    toast.success(`„${subject}“ gesendet`);
    return;
  }
  if (res.jobId) pendingJobs.set(res.jobId, { accountId, subject });
  const sendAt = res.sendAt ? new Date(res.sendAt) : new Date();
  const soon = sendAt.getTime() - Date.now() < 65_000;
  if (soon && res.jobId) {
    lingerUntil = Math.max(lingerUntil, sendAt.getTime() + 500);
    const jobId = res.jobId;
    toast('Nachricht wird gesendet …', {
      description: subject,
      duration: Math.max(3000, sendAt.getTime() - Date.now()),
      action: {
        label: 'Rückgängig',
        onClick: async () => {
          try {
            const r = await api<{ message: OutgoingMessage }>(`/mail/scheduled/${pathId(jobId)}/cancel`, { method: 'POST' });
            pendingJobs.delete(jobId);
            openComposer(restoreInit(accountId, r.message));
            toast.info('Versand abgebrochen');
          } catch (err) {
            toast.error(`Rückgängig nicht mehr möglich: ${errorMessage(err)}`);
          }
        },
      },
    });
  } else {
    toast.success(`Geplant für ${format(sendAt, "EEEE, d. MMMM 'um' HH:mm", { locale: de })}`, { description: subject });
  }
}

export async function retryJob(jobId: string) {
  try {
    await api(`/mail/scheduled/${pathId(jobId)}/retry`, { method: 'POST' });
    toast.info('Versand wird erneut versucht');
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

/** Fehlgeschlagenen Auftrag verwerfen (Server löscht Inhalt und gibt Anhänge frei) */
export async function discardJob(jobId: string): Promise<boolean> {
  try {
    await api(`/mail/scheduled/${pathId(jobId)}`, { method: 'DELETE' });
    pendingJobs.delete(jobId);
    return true;
  } catch (err) {
    toast.error(errorMessage(err));
    return false;
  }
}

export async function cancelJob(jobId: string): Promise<OutgoingMessage | undefined> {
  try {
    const r = await api<{ message: OutgoingMessage }>(`/mail/scheduled/${pathId(jobId)}/cancel`, { method: 'POST' });
    pendingJobs.delete(jobId);
    return r.message;
  } catch (err) {
    toast.error(errorMessage(err));
    return undefined;
  }
}
