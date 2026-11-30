/**
 * Dienst: meldet der Tab-Leiste unten die offenen Entwürfe (Verfassen-Fenster im Hauptfenster)
 * und die zuletzt geöffneten Nachrichten.
 */
import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Mail, PenLine } from 'lucide-react';
import { setDockItems, type DockItem } from '@/layout/dock-store';
import { messageUrl } from './links';
import { forgetRecentMessage, useRecentMessages } from './recent';
import { setComposerMinimized, useComposers } from './compose/store';

export function MailDock() {
  const composers = useComposers();
  const recent = useRecentMessages();
  const navigate = useNavigate();
  const loc = useLocation();
  const openKey = loc.pathname.startsWith('/mail') ? new URLSearchParams(loc.search).get('m') : null;

  useEffect(() => {
    const items: DockItem[] = [
      ...composers.map<DockItem>((c) => ({
        key: `compose:${c.key}`,
        group: 'drafts',
        icon: PenLine,
        label: c.title || 'Neue Nachricht',
        title: `Entwurf: ${c.title || 'Neue Nachricht'}`,
        active: !c.minimized,
        // Wie in Outlook: Klick auf den offenen Entwurf legt ihn ab
        onClick: () => setComposerMinimized(c.key, !c.minimized),
      })),
      ...recent.map<DockItem>((r) => ({
        key: `msg:${r.key}`,
        group: 'recent',
        icon: Mail,
        label: r.subject || '(kein Betreff)',
        active: r.key === openKey,
        onClick: () => navigate(messageUrl(r.ref)),
        onClose: () => forgetRecentMessage(r.key),
      })),
    ];
    setDockItems('mail', items);
  }, [composers, recent, openKey, navigate]);

  useEffect(() => () => setDockItems('mail', []), []);
  return null;
}
