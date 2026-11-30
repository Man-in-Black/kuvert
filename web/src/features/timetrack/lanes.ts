/** Verteilung sich überlappender Zeitbereiche auf Spuren (für die Zeitstrahlen). */

/** Höchstens so viele Spuren; weitere Überlappungen teilen sich eine Spur */
export const MAX_LANES = 3;

type Span = { from: number; to: number };

/**
 * Ordnet jedem Bereich (in der gegebenen Reihenfolge) die erste Spur zu, in der er nichts überdeckt.
 * Sind alle Spuren belegt, kommt er in die mit den wenigsten Überschneidungen ab `fallbackFrom`
 * (z. B. 1, damit Spur 0 einem hervorgehobenen ersten Bereich allein gehört).
 */
export function assignLanes(items: Span[], fallbackFrom = 0): { laneOf: number[]; lanes: number } {
  const lanes: Span[][] = [];
  const clash = (lane: Span[], o: Span) => lane.filter((x) => x.from < o.to && x.to > o.from).length;
  const laneOf = items.map((o) => {
    let lane = lanes.findIndex((l) => !clash(l, o));
    if (lane < 0 && lanes.length < MAX_LANES) lane = lanes.push([]) - 1;
    if (lane < 0) {
      lane = Math.min(fallbackFrom, lanes.length - 1);
      for (let i = lane + 1; i < lanes.length; i++) if (clash(lanes[i]!, o) < clash(lanes[lane]!, o)) lane = i;
    }
    lanes[lane]!.push(o);
    return lane;
  });
  return { laneOf, lanes: Math.max(1, lanes.length) };
}

/** Eine Spur in voller Leistenhöhe (12 px); bei 2–3 Spuren schmalere Streifen mit 1 px Abstand */
export function laneLayout(lanes: number) {
  const h = lanes === 1 ? 12 : lanes === 2 ? 9 : 7;
  return {
    barH: lanes * h + (lanes - 1),
    style: (lane: number) => (lanes === 1 ? { top: 0, bottom: 0 } : { top: lane * (h + 1), height: h }),
  };
}
