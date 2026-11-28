/**
 * OAuth2 (Microsoft Identity Platform v2) für Microsoft 365 / Outlook.com.
 */
import { config } from '../../config.js';
import { apiJson } from '../../core/http.js';
import type { AccountSetupResult, OAuthHandler } from '../../core/module.js';
import { OAuthClient, decodeJwtPayload } from '../../core/oauth.js';

export const MS_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'User.Read',
  'Mail.ReadWrite',
  'Mail.Send',
  'Mail.ReadWrite.Shared',
  'Mail.Send.Shared',
  'MailboxSettings.ReadWrite',
  'Calendars.ReadWrite',
  'Calendars.ReadWrite.Shared',
  'Contacts.ReadWrite',
  'Tasks.ReadWrite',
  'Files.ReadWrite.All',
  'OnlineMeetings.ReadWrite',
  'People.Read',
  'User.ReadBasic.All',
];

/**
 * Teams-Chat (Chat.ReadWrite) wird nur für Konten angefragt, die den Teams-Chat in Kuvert
 * verbinden (inkrementelle Zustimmung, Funktion "chat"). So bleiben bestehende Konten und
 * Organisationen, die nur Mail/Kalender freigegeben haben, unberührt.
 */
export const MS_CHAT_SCOPES = ['Chat.ReadWrite'];

/**
 * Online-Status der Teams-Kontakte (Funktion "presence"). Eigene Funktion statt Teil von "chat":
 * Microsoft lehnt den Token-Refresh ab, wenn darin eine nicht erteilte Berechtigung steht –
 * bestehende Teams-Verbindungen bekommen sie erst nach erneuter Zustimmung bzw. sobald die
 * Organisation sie erteilt hat (die Teams-Brücke prüft das selbst).
 */
export const MS_PRESENCE_SCOPES = ['Presence.Read.All'];

/** Berechtigungen für die angefragten Zusatzfunktionen */
export function msExtraScopes(features: readonly string[] | undefined): string[] {
  return [...(features?.includes('chat') ? MS_CHAT_SCOPES : []), ...(features?.includes('presence') ? MS_PRESENCE_SCOPES : [])];
}

/** Scopes für den Token-Refresh eines Kontos (inkl. bereits erteilter Zusatzberechtigungen) */
export function msRefreshScopes(accountConfig: Record<string, unknown>): string[] | undefined {
  const features = Array.isArray(accountConfig.oauthFeatures) ? (accountConfig.oauthFeatures as unknown[]).map(String) : [];
  const extra = msExtraScopes(features);
  return extra.length ? [...MS_SCOPES, ...extra] : undefined;
}

let cached: { key: string; client: OAuthClient } | null = null;

/** OAuth-Client (wird bei geänderter Konfiguration neu erzeugt). */
export function msOAuthClient(): OAuthClient {
  const tenant = config.microsoft.tenant || 'common';
  const key = `${tenant}|${config.microsoft.clientId}|${config.microsoft.clientSecret}`;
  if (cached?.key === key) return cached.client;
  const client = new OAuthClient({
    authorizeUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    clientId: config.microsoft.clientId,
    clientSecret: config.microsoft.clientSecret || undefined,
    scopes: MS_SCOPES,
    extraAuthParams: { prompt: 'select_account' },
    sendScopeOnRefresh: true,
  });
  cached = { key, client };
  return client;
}

/** Kuvert nimmt Konten aus mehreren Organisationen an (nicht auf einen Mandanten festgelegt)? */
function multiTenant(): boolean {
  return ['common', 'organizations'].includes((config.microsoft.tenant || 'common').toLowerCase());
}

/**
 * Fehler, die eine fehlende Zustimmung der Organisation bedeuten:
 * 700016 = App im Verzeichnis unbekannt (noch keine Unternehmensanwendung), 65001 = nicht zugestimmt,
 * 90094/90095 = Administratorgenehmigung erforderlich.
 */
const CONSENT_ERRORS = /\bAADSTS(700016|65001|90094|90095)\b/;

export const msOAuth: OAuthHandler = {
  getAuthorizeUrl(p) {
    return msOAuthClient().buildAuthorizeUrl({ ...p, extraScopes: msExtraScopes(p.features) });
  },

  async handleCallback({ code, redirectUri, codeVerifier, features }): Promise<AccountSetupResult> {
    const tokens = await msOAuthClient().exchangeCode(code, redirectUri, codeVerifier);
    const me = await apiJson<{ displayName?: string; mail?: string | null; userPrincipalName?: string }>(
      'https://graph.microsoft.com/v1.0/me?$select=displayName,mail,userPrincipalName',
      { token: tokens.accessToken },
    );
    const idClaims = decodeJwtPayload<{ preferred_username?: string; email?: string; tid?: string; name?: string }>(tokens.idToken);
    const email = me.mail || me.userPrincipalName || idClaims?.email || idClaims?.preferred_username;
    if (!email) throw new Error('E-Mail-Adresse des Microsoft-Kontos konnte nicht ermittelt werden');
    return {
      email,
      name: me.displayName || idClaims?.name || email,
      config: { tenantId: idClaims?.tid ?? null, userPrincipalName: me.userPrincipalName ?? null, oauthFeatures: features ?? [] },
      secrets: { tokens },
      settings: { sharedMailboxes: [] },
    };
  },

  adminConsent: {
    available: () => !!config.microsoft.clientId && multiTenant(),
    url({ tenant, redirectUri, state }) {
      const q = new URLSearchParams({
        client_id: config.microsoft.clientId,
        // .default = alle in der App-Registrierung hinterlegten Berechtigungen
        scope: 'https://graph.microsoft.com/.default',
        redirect_uri: redirectUri,
      });
      if (state) q.set('state', state);
      return `https://login.microsoftonline.com/${encodeURIComponent(tenant || 'organizations')}/v2.0/adminconsent?${q.toString()}`;
    },
    tenantFromError(message) {
      if (!multiTenant() || !CONSENT_ERRORS.test(message)) return null;
      return /directory '([0-9a-f-]{36})'/i.exec(message)?.[1] ?? 'organizations';
    },
  },
};
