/**
 * Export und Import der Konfiguration (Einstellungen → Sichern & Übertragen, Admin → Konfiguration sichern).
 * Das Dateiformat ist bewusst lesbares JSON; Zugangsdaten stehen nur mit Passphrase und dann verschlüsselt im Block `secrets`.
 */

export const CONFIG_FILE_FORMAT = 'kuvert-config';
export const CONFIG_FILE_VERSION = 1;

export type ConfigKind = 'user' | 'system';

/** Ein Abschnitt der Konfiguration (Einstellungen, Signaturen, Dienste …) */
export interface ConfigSectionInfo {
  id: string;
  label: string;
  /** Enthält Zugangsdaten (Passwörter, Tokens, Schlüssel) – nur mit Passphrase exportierbar */
  hasSecrets: boolean;
}

export interface ConfigSectionsView {
  /** Abschnitte dieser Art (Benutzer: eigene Abschnitte; Admin: Systemabschnitte) */
  sections: ConfigSectionInfo[];
  /** Nur Admin: Abschnitte, die je Benutzer mitkommen */
  userSections?: ConfigSectionInfo[];
}

/** Verschlüsselter Block mit allen Zugangsdaten der Datei */
export interface ConfigSecretsBlock {
  alg: 'scrypt-aes-256-gcm';
  n: number;
  r: number;
  p: number;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

export interface ConfigFileUser {
  /** Interne ID auf der Quell-Instanz (bleibt beim Import erhalten, wenn frei) */
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  disabled: boolean;
  mustChangePassword?: boolean;
  /** Adresse vom Benutzer selbst gewählt (unbestätigt, keine SSO-Verknüpfung per E-Mail) */
  emailSelfSet?: boolean;
  sections: Record<string, unknown>;
}

export interface ConfigFile {
  format: typeof CONFIG_FILE_FORMAT;
  version: number;
  kind: ConfigKind;
  exportedAt: string;
  kuvertVersion: string;
  /** E-Mail-Adresse des exportierenden Benutzers */
  exportedBy: string;
  /** Bezeichnungen der enthaltenen Abschnitte (zur Anzeige beim Import) */
  labels: Record<string, string>;
  sections: Record<string, unknown>;
  /** Nur Admin-Export mit Benutzern */
  users?: ConfigFileUser[];
  secrets: ConfigSecretsBlock | null;
}

export interface ConfigExportRequest {
  /** Leer/fehlt = alle Abschnitte */
  sections?: string[];
  /** Nur Admin: alle Benutzer mit ihrer Konfiguration einschließen */
  includeUsers?: boolean;
  /** Mit Passphrase werden Zugangsdaten verschlüsselt mitexportiert; ohne bleiben sie außen vor */
  passphrase?: string;
  /** Aktuelles Passwort – Pflicht, sobald Zugangsdaten exportiert werden */
  password?: string;
}

export interface ConfigImportRequest {
  file: ConfigFile;
  /** Leer/fehlt = alle in der Datei enthaltenen Abschnitte */
  sections?: string[];
  /** Nur Admin: Benutzer aus der Datei übernehmen */
  includeUsers?: boolean;
  /** Passphrase der Datei – ohne werden enthaltene Zugangsdaten nicht übernommen */
  passphrase?: string;
  /** Aktuelles Passwort (Pflicht) */
  password?: string;
}

export interface ConfigImportSectionResult {
  id: string;
  label: string;
  status: 'ok' | 'error';
  message?: string;
  warnings: string[];
}

export interface ConfigImportUserResult {
  email: string;
  action: 'created' | 'updated' | 'error';
  message?: string;
  sections: ConfigImportSectionResult[];
}

export interface ConfigImportResult {
  sections: ConfigImportSectionResult[];
  users?: ConfigImportUserResult[];
  /** Zugangsdaten aus der Datei übernommen? */
  secretsApplied: boolean;
  /** Manche Änderungen (z. B. Module) wirken erst nach einem Neustart */
  restartRequired: boolean;
}
