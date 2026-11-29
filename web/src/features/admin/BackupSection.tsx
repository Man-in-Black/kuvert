import { DatabaseBackup } from 'lucide-react';
import { PageHeader } from '@/components/ui';
import { ConfigTransfer } from '@/features/settings/transfer/ConfigTransfer';

/** Admin → Konfiguration sichern: Systemkonfiguration und alle Benutzer exportieren/importieren */
export function BackupSection() {
  return (
    <div className="space-y-5">
      <PageHeader
        icon={<DatabaseBackup />}
        title="Konfiguration sichern"
        description="Gesamte Konfiguration – Dienste, Richtlinien, Module, Gruppen, Modul-Anbindungen und alle Benutzer mit ihren Einstellungen – exportieren und wieder einspielen. Nutzdaten wie Mails, Chats oder Zeiteinträge gehören nicht dazu."
      />
      <ConfigTransfer mode="admin" />
    </div>
  );
}
