import { ConfigTransfer } from '../transfer/ConfigTransfer';
import { SectionHeader } from '../ui';

/** Einstellungen → Sichern & Übertragen: eigene Konfiguration exportieren und importieren */
export function TransferSection() {
  return (
    <div>
      <SectionHeader
        title="Sichern & Übertragen"
        description="Exportiere deine Konfiguration als Datei – als Sicherung oder um sie in eine andere Kuvert-Instanz zu übernehmen – und spiele sie bei Bedarf wieder ein."
      />
      <ConfigTransfer mode="user" />
    </div>
  );
}
