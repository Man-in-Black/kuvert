/**
 * Kamera-Effekte im Anruf, zwei Reiter:
 *  - Hintergrund: kein Effekt, weichzeichnen (leicht/stark), mitgelieferte Hintergründe oder ein
 *    eigenes Bild; dazu „Nur eine Person“.
 *  - Bild: Verbesserungen (aufhellen, weicher Fokus, lebendige Farben), auch ohne Hintergrund-Effekt.
 * Daneben in der Leiste der Schalter „HQ“ für das genauere Modell. Die Auswahl merkt sich der
 * Browser und wendet sie beim nächsten Einschalten der Kamera wieder an.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocalParticipant, useRoomContext } from '@livekit/components-react';
import { toast } from 'sonner';
import { Ban, ImagePlus, Loader2, WandSparkles } from 'lucide-react';
import { Switch } from '@/components/ui';
import { cn } from '@/lib/utils';
import {
  BACKGROUNDS,
  backgroundUrl,
  customBackground,
  savedEffect,
  savedEnhancements,
  savedQuality,
  savedSinglePerson,
  selectEffect,
  selectEnhancements,
  selectQuality,
  selectSinglePerson,
  setCustomBackground,
  type EffectId,
  type EffectQuality,
  type Enhancements,
} from './effects';

const ENHANCEMENTS: { key: keyof Enhancements; label: string; hint: string }[] = [
  { key: 'light', label: 'Aufhellen', hint: 'Hebt dunkle Bereiche an – hilft bei schwachem Licht oder Gegenlicht.' },
  { key: 'smooth', label: 'Weicher Fokus', hint: 'Glättet Haut und feine Unruhe im Bild, Kanten bleiben scharf.' },
  { key: 'vivid', label: 'Lebendige Farben', hint: 'Etwas kräftigere, leicht wärmere Farben gegen fahle Webcam-Bilder.' },
];

export function BackgroundMenu() {
  const room = useRoomContext();
  const { isCameraEnabled } = useLocalParticipant();
  const [open, setOpen] = useState(false);
  const [effect, setEffect] = useState<EffectId>(savedEffect);
  const [busy, setBusy] = useState<EffectId | null>(null);
  const [custom, setCustom] = useState<string | null>(customBackground);
  const [quality, setQuality] = useState<EffectQuality>(savedQuality);
  const [qualityBusy, setQualityBusy] = useState(false);
  const [tab, setTab] = useState<'background' | 'image'>('background');
  const [single, setSingle] = useState(savedSinglePerson);
  const [enh, setEnh] = useState<Enhancements>(savedEnhancements);
  const [enhBusy, setEnhBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Schließen bei Klick daneben bzw. Escape
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Vorschaubilder erst beim ersten Öffnen zeichnen
  const thumbs = useMemo(() => (open ? Object.fromEntries(BACKGROUNDS.map((b) => [b.id, backgroundUrl(b.id)])) : null), [open]);

  const choose = async (id: EffectId) => {
    if (busy) return;
    setBusy(id);
    try {
      await selectEffect(room, id);
      setEffect(id);
    } catch (err) {
      toast.error('Hintergrund lässt sich nicht anwenden', { description: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const toggleQuality = async () => {
    if (qualityBusy) return;
    const next: EffectQuality = quality === 'high' ? 'standard' : 'high';
    setQualityBusy(true);
    try {
      await selectQuality(room, next);
      setQuality(next);
    } catch (err) {
      toast.error('Qualität lässt sich nicht umstellen', { description: err instanceof Error ? err.message : String(err) });
    } finally {
      setQualityBusy(false);
    }
  };

  const toggleEnhancement = async (key: keyof Enhancements) => {
    if (enhBusy) return;
    const next = { ...enh, [key]: !enh[key] };
    setEnhBusy(true);
    try {
      await selectEnhancements(room, next);
      setEnh(next);
    } catch (err) {
      toast.error('Bildverbesserung lässt sich nicht anwenden', { description: err instanceof Error ? err.message : String(err) });
    } finally {
      setEnhBusy(false);
    }
  };

  const upload = async (file: File | undefined) => {
    if (!file) return;
    try {
      setCustom(await setCustomBackground(file));
      await choose('custom');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const tile = (id: EffectId, label: string, content: ReactNode) => (
    <button
      key={id}
      type="button"
      onClick={() => void choose(id)}
      title={label}
      aria-label={label}
      aria-pressed={effect === id}
      className={cn(
        'group relative flex aspect-video items-center justify-center overflow-hidden rounded-lg bg-white/5 ring-2 transition',
        effect === id ? 'ring-primary' : 'ring-transparent hover:ring-white/30',
      )}
    >
      {content}
      <span className="absolute inset-x-0 bottom-0 truncate bg-black/55 px-1 py-0.5 text-[10px] leading-tight text-white">{label}</span>
      {busy === id && (
        <span className="absolute inset-0 flex items-center justify-center bg-black/50">
          <Loader2 className="h-5 w-5 animate-spin" />
        </span>
      )}
    </button>
  );

  const high = quality === 'high';
  const enhancing = enh.light || enh.smooth || enh.vivid;

  return (
    <>
      <div ref={box} className="relative">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          title="Hintergrund und Bild"
          aria-label="Hintergrund und Bild"
          aria-expanded={open}
          className={cn(
            'flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors',
            effect !== 'none' || enhancing ? 'bg-primary hover:brightness-110' : 'bg-white/10 hover:bg-white/20',
          )}
        >
          <WandSparkles className="h-5 w-5" />
        </button>

        {open && (
          <div className="absolute bottom-full left-1/2 z-30 mb-3 w-[min(360px,calc(100vw-1.5rem))] -translate-x-1/2 rounded-xl bg-[#181b21] p-3 text-sm shadow-2xl ring-1 ring-white/10">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex rounded-lg bg-white/5 p-0.5 text-xs" role="tablist">
                {(
                  [
                    ['background', 'Hintergrund'],
                    ['image', 'Bild'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    onClick={() => setTab(id)}
                    className={cn('rounded-md px-3 py-1 font-medium', tab === id ? 'bg-white/15 text-white' : 'text-white/60 hover:text-white')}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {!isCameraEnabled && <span className="text-right text-xs text-white/50">greift, sobald die Kamera an ist</span>}
            </div>
            {tab === 'image' ? (
              <div className="space-y-1.5">
                {ENHANCEMENTS.map((x) => (
                  <div key={x.key} className="flex items-start gap-3 rounded-lg bg-white/5 px-2.5 py-2">
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium">{x.label}</span>
                      <span className="block text-xs text-white/50">{x.hint}</span>
                    </span>
                    <Switch checked={enh[x.key]} disabled={enhBusy} onChange={() => void toggleEnhancement(x.key)} />
                  </div>
                ))}
                <p className="pt-1 text-xs text-white/50">Wirkt auch ohne Hintergrund-Effekt. Was du siehst, sehen auch die anderen.</p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-2">
                  {tile('none', 'Kein Effekt', <Ban className="h-5 w-5 text-white/70" />)}
                  {tile(
                    'blur-light',
                    'Leicht unscharf',
                    <span className="h-full w-full bg-[linear-gradient(135deg,#6b7280,#9ca3af)] blur-[2px]" />,
                  )}
                  {tile('blur', 'Unscharf', <span className="h-full w-full bg-[linear-gradient(135deg,#6b7280,#9ca3af)] blur-[5px]" />)}
                  {BACKGROUNDS.map((b) =>
                    tile(`bg:${b.id}`, b.label, thumbs ? <img src={thumbs[b.id]} alt="" className="h-full w-full object-cover" /> : null),
                  )}
                  {custom ? (
                    tile('custom', 'Eigenes Bild', <img src={custom} alt="" className="h-full w-full object-cover" />)
                  ) : (
                    <button
                      type="button"
                      onClick={() => fileInput.current?.click()}
                      className="flex aspect-video flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-white/25 text-xs text-white/70 hover:border-white/50 hover:text-white"
                    >
                      <ImagePlus className="h-5 w-5" />
                      Eigenes Bild
                    </button>
                  )}
                </div>
                {custom && (
                  <button type="button" onClick={() => fileInput.current?.click()} className="mt-2 text-xs text-white/60 hover:text-white">
                    Anderes eigenes Bild wählen …
                  </button>
                )}
                <input
                  ref={fileInput}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => {
                    void upload(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <div className="mt-3 flex items-start gap-3 rounded-lg bg-white/5 px-2.5 py-2">
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">Nur eine Person</span>
                    <span className="block text-xs text-white/50">
                      Schneidet nur die Person in der Mitte aus; wer dahinter durchläuft, verschwindet im Hintergrund.
                    </span>
                  </span>
                  <Switch
                    checked={single}
                    onChange={(v) => {
                      selectSinglePerson(room, v);
                      setSingle(v);
                    }}
                  />
                </div>
                <p className="mt-2 text-xs text-white/50">Die Erkennung läuft nur in deinem Browser – es wird kein Bild hochgeladen.</p>
              </>
            )}
          </div>
        )}
      </div>
      {/* Hohe Qualität direkt in der Leiste umschalten; gilt auch, wenn gerade kein Effekt aktiv ist */}
      <button
        type="button"
        onClick={() => void toggleQuality()}
        disabled={qualityBusy}
        aria-pressed={high}
        title={
          high
            ? 'Hohe Qualität ist an – genaueres Modell für Haare und Kanten. Klicken zum Ausschalten.'
            : 'Hohe Qualität einschalten – genaueres Modell für Haare und Kanten, braucht mehr Rechenleistung und lädt beim ersten Mal rund 16 MB.'
        }
        aria-label="Hohe Qualität für den Hintergrund-Effekt"
        className={cn(
          'flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full px-2.5 text-xs font-bold tracking-wide transition-colors disabled:cursor-wait',
          high ? 'bg-primary hover:brightness-110' : 'bg-white/10 text-white/70 hover:bg-white/20 hover:text-white',
          effect === 'none' && !high && 'opacity-60',
        )}
      >
        {qualityBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : 'HQ'}
      </button>
    </>
  );
}
