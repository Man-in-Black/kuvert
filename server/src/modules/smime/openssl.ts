/**
 * Dünne Hülle um das OpenSSL-CLI (cms/pkcs12). OpenSSL ist im Docker-Image
 * enthalten und deckt alle S/MIME-Varianten (inkl. Outlook-kompatibel) robust ab.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto, { X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config } from '../../config.js';

/**
 * Fehler eines openssl-Aufrufs. `message` ist für Benutzer bestimmt (nur der Grund, ohne Pfade/Quelltextstellen,
 * siehe opensslReason); die vollständige Ausgabe steht in `stderr` (nur fürs Protokoll).
 */
export class OpenSslError extends Error {
  constructor(
    message: string,
    public stderr: string,
    public code: number | null,
  ) {
    super(message);
  }
}

/**
 * Kurzer, unbedenklicher Grund aus der openssl-Fehlerausgabe. Zeilen der Form
 * `<tid>:error:<code>:<bibliothek>:<funktion>:<grund>:<quelldatei>:<zeile>:` liefern nur <grund>; sonst die erste
 * Zeile ohne Pfade (temporäres Arbeitsverzeichnis, Quelltextdateien) und ohne Hex-Kennungen.
 */
export function opensslReason(stderr: string): string {
  const reasons = [...stderr.matchAll(/:error:[0-9A-F]+:[^:\n]*:[^:\n]*:([^:\n]+)/gi)].map((m) => m[1]!.trim()).filter(Boolean);
  if (reasons.length) return [...new Set(reasons)].slice(0, 2).join('; ').slice(0, 200);
  const line = stderr.split('\n').find((l) => l.trim()) ?? '';
  const clean = line
    .replace(/(?:[A-Za-z]:)?[\\/]?(?:[\w.~-]+[\\/])+[\w.~-]*/g, '…')
    .replace(/\b[0-9A-F]{12,}\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.slice(0, 200);
}

/**
 * Höchstzahl gleichzeitig laufender openssl-Prozesse. Jede S/MIME-Nachricht in der Anzeige startet einen Prozess
 * (Entschlüsseln, Prüfen) – ohne Grenze ließen sich mit vielen parallelen Anfragen beliebig viele Prozesse starten.
 * Weitere Aufrufe warten in einer Warteschlange (FIFO).
 */
const MAX_PARALLEL = 4;
/** Längstens so lange in der Warteschlange warten, danach Fehler (statt unbegrenzt aufzustauen) */
const QUEUE_TIMEOUT_MS = 60_000;
/** Ein einzelner openssl-Lauf darf höchstens so lange dauern */
const RUN_TIMEOUT_MS = 60_000;
let active = 0;
const waiting: { start: () => void; timer: NodeJS.Timeout }[] = [];

function acquire(): Promise<void> {
  if (active < MAX_PARALLEL) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const entry = {
      start: () => {
        clearTimeout(entry.timer);
        active++;
        resolve();
      },
      timer: setTimeout(() => {
        const i = waiting.indexOf(entry);
        if (i >= 0) waiting.splice(i, 1);
        reject(new OpenSslError('S/MIME ist gerade ausgelastet – bitte später erneut versuchen', '', null));
      }, QUEUE_TIMEOUT_MS),
    };
    waiting.push(entry);
  });
}

function release() {
  active--;
  waiting.shift()?.start();
}

/** Aktuelle Auslastung (für Tests/Diagnose) */
export function opensslLoad(): { active: number; waiting: number } {
  return { active, waiting: waiting.length };
}

export function opensslAvailable(): boolean {
  try {
    return spawnSync(config.smime.opensslBin, ['version'], { timeout: 3000 }).status === 0;
  } catch {
    return false;
  }
}

/** Führt openssl aus; `files` werden in ein temporäres Verzeichnis geschrieben ({name} im Argument ersetzt). */
export async function openssl(
  args: string[],
  files: Record<string, Buffer | string> = {},
  opts: { env?: Record<string, string>; outputs?: string[] } = {},
): Promise<{ stdout: Buffer; outputs: Record<string, Buffer>; stderr: string }> {
  await acquire();
  try {
    return await runOpenssl(args, files, opts);
  } finally {
    release();
  }
}

async function runOpenssl(
  args: string[],
  files: Record<string, Buffer | string>,
  opts: { env?: Record<string, string>; outputs?: string[] },
): Promise<{ stdout: Buffer; outputs: Record<string, Buffer>; stderr: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kuvert-smime-'));
  try {
    for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(dir, name), content, { mode: 0o600 });
    const resolved = args.map((a) => a.replace(/\{([\w.-]+)\}/g, (_, n: string) => path.join(dir, n)));
    const { stdout, stderr, code } = await new Promise<{ stdout: Buffer; stderr: string; code: number | null }>((resolve, reject) => {
      const p = spawn(config.smime.opensslBin, resolved, { env: { ...process.env, ...(opts.env ?? {}) }, timeout: RUN_TIMEOUT_MS });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      p.stdout.on('data', (d: Buffer) => out.push(d));
      p.stderr.on('data', (d: Buffer) => err.push(d));
      // Startfehler (z. B. ENOENT) enthalten den Programmpfad – nicht an Benutzer weiterreichen
      p.on('error', (e) => reject(new OpenSslError('OpenSSL konnte nicht ausgeführt werden', String(e?.message ?? e), null)));
      p.on('close', (c) => resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), code: c }));
    });
    const outputs: Record<string, Buffer> = {};
    for (const name of opts.outputs ?? []) {
      try {
        outputs[name] = await fs.readFile(path.join(dir, name));
      } catch {
        /* nicht erzeugt */
      }
    }
    if (code !== 0) throw new OpenSslError(opensslReason(stderr) || `openssl Fehler (${code ?? 'abgebrochen'})`, stderr, code);
    return { stdout, outputs, stderr };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export interface CertDetails {
  subject: string;
  issuer: string;
  notBefore: string;
  notAfter: string;
  fingerprint: string;
  emails: string[];
  pem: string;
}

/** Zerlegt eine PEM-Datei in einzelne Zertifikate. */
export function splitPem(pem: string): string[] {
  return pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
}

/** Akzeptiert PEM oder DER und liefert PEM. */
export function toPem(data: Buffer): string {
  const text = data.toString('utf8');
  if (text.includes('-----BEGIN CERTIFICATE-----')) return splitPem(text).join('\n') + '\n';
  return new X509Certificate(data).toString();
}

/** Plausible einzelne Adresse: kein Leerraum, keine Trenner, genau ein @ */
const EMAIL_RE = /^[^\s@,;<>"()]+@[^\s@,;<>"()]+$/;

/**
 * rfc822Name-Einträge aus X509Certificate.subjectAltName. Node trennt Einträge mit „, “ und
 * setzt Werte mit Sonderzeichen als JSON-String in Anführungszeichen (Komma als \u002c) –
 * solche Werte werden dekodiert und wie alle anderen streng geprüft.
 */
export function sanEmails(san: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (san ?? '').split(', ')) {
    const m = part.match(/^email:(.+)$/i);
    if (!m) continue;
    let v = m[1]!;
    if (v.startsWith('"')) {
      try {
        v = JSON.parse(v) as string;
      } catch {
        continue;
      }
    }
    const addr = v.trim().toLowerCase();
    if (EMAIL_RE.test(addr)) out.push(addr);
  }
  return out;
}

export function certDetails(pem: string): CertDetails {
  const x = new X509Certificate(pem);
  const emails = new Set<string>(sanEmails(x.subjectAltName));
  // Nur ohne SAN-Adressen auf das Subject-Attribut emailAddress zurückgreifen – und zwar
  // auf das echte Attribut (strukturiert gelesen), nicht auf Text wie „CN=Mallory emailAddress=…“
  if (!emails.size) {
    const subj = x.toLegacyObject().subject as Record<string, string | string[] | undefined> | undefined;
    const raw = subj?.emailAddress;
    for (const v of Array.isArray(raw) ? raw : raw ? [raw] : []) {
      const addr = v.trim().toLowerCase();
      if (EMAIL_RE.test(addr)) emails.add(addr);
    }
  }
  return {
    subject: x.subject.replace(/\n/g, ', '),
    issuer: x.issuer.replace(/\n/g, ', '),
    notBefore: new Date(x.validFrom).toISOString(),
    notAfter: new Date(x.validTo).toISOString(),
    fingerprint: x.fingerprint256,
    emails: [...emails],
    pem: x.toString(),
  };
}

/** Fehler beim Zertifikatsimport, dessen Text für Benutzer bestimmt ist (ohne Pfade/Interna) */
export class CertImportError extends Error {}

/** Gehört der private Schlüssel zum Zertifikat? (Vergleich der öffentlichen Schlüssel) */
export function keyMatchesCert(certPem: string, key: crypto.KeyObject): boolean {
  try {
    return new X509Certificate(certPem).checkPrivateKey(key);
  } catch {
    return false;
  }
}

/** Liest eine PKCS#12-Datei (.p12/.pfx) → Zertifikat, Schlüssel, Kette. */
export async function readPkcs12(p12: Buffer, password: string): Promise<{ certPem: string; keyPem: string; chainPem: string }> {
  const env = { KUVERT_P12_PASS: password };
  const run = async (extra: string[], legacy: boolean) =>
    (await openssl(['pkcs12', '-in', '{in.p12}', '-passin', 'env:KUVERT_P12_PASS', ...(legacy ? ['-legacy'] : []), ...extra], { 'in.p12': p12 }, { env }))
      .stdout.toString('utf8');
  let legacy = false;
  let keyPem: string;
  try {
    keyPem = await run(['-nocerts', '-nodes'], false);
  } catch (err) {
    // Ältere PFX-Dateien (RC2/3DES) benötigen unter OpenSSL 3 den Legacy-Provider
    legacy = true;
    try {
      keyPem = await run(['-nocerts', '-nodes'], true);
    } catch {
      const reason = err instanceof OpenSslError && err.message ? `: ${err.message}` : '';
      throw new CertImportError(`PKCS#12 konnte nicht gelesen werden (Passwort falsch?)${reason}`);
    }
  }
  const certPem = splitPem(await run(['-nokeys', '-clcerts'], legacy))[0];
  const chainPem = splitPem(await run(['-nokeys', '-cacerts'], legacy)).join('\n');
  const key = keyPem.match(/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC )?PRIVATE KEY-----/)?.[0];
  if (!certPem || !key) throw new CertImportError('Die Datei enthält kein Zertifikat mit privatem Schlüssel');
  // Plausibilität: Schlüssel passt zum Zertifikat
  let keyObj: crypto.KeyObject;
  try {
    keyObj = crypto.createPrivateKey(key);
  } catch {
    throw new CertImportError('Der private Schlüssel in der Datei ist ungültig');
  }
  if (!keyMatchesCert(certPem, keyObj)) throw new CertImportError('Privater Schlüssel passt nicht zum Zertifikat');
  return { certPem, keyPem: key + '\n', chainPem: chainPem ? chainPem + '\n' : '' };
}
