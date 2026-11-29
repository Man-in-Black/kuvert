import { useEffect, useState } from 'react';

function useMediaQuery(query: string): boolean {
  const [match, setMatch] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setMatch(m.matches);
    on();
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [query]);
  return match;
}

/** true unterhalb der md-Breite (768 px) */
export function useIsMobile(): boolean {
  return useMediaQuery('(max-width: 767px)');
}

/** true bei Touch als Hauptzeiger (Handy, Tablet) – für Gesten und größere Tippflächen */
export function useCoarsePointer(): boolean {
  return useMediaQuery('(pointer: coarse)');
}
