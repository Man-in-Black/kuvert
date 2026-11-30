/**
 * Zuletzt offene Ansicht eines Bereichs (z. B. Mailordner, Chat-Unterhaltung), damit ein Klick
 * auf den Navigationseintrag aus einem anderen Bereich dorthin zurückführt (NavItem.lastPath).
 * Gilt für die Sitzung des Tabs (sessionStorage), damit nach einem Benutzerwechsel im selben
 * Browser keine fremden IDs übrig bleiben.
 */
export function lastViewStore(key: string, base: string) {
  let last: string | null = null;
  const own = (p: string | null) => !!p && (p === base || p.startsWith(`${base}/`) || p.startsWith(`${base}?`));
  return {
    /** path = Pfad samt Suchteil; Pfade außerhalb des Bereichs werden ignoriert */
    remember(path: string): void {
      if (!own(path)) return;
      last = path;
      try {
        sessionStorage.setItem(key, path);
      } catch {
        /* egal */
      }
    },
    last(): string | null {
      if (last === null) {
        try {
          last = sessionStorage.getItem(key);
        } catch {
          /* egal */
        }
      }
      return own(last) ? last : null;
    },
  };
}
