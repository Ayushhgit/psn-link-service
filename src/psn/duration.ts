/** Parse PSN ISO 8601 durations like "PT228H56M33S" (PSN never goes past hours, but days are handled too). */
export function isoDurationToSeconds(iso: string | undefined | null): number {
  if (!iso) return 0;
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso.trim());
  if (!m) return 0;
  const [, d, h, min, s] = m.map((x) => (x ? Number(x) : 0));
  return Math.round(d * 86400 + h * 3600 + min * 60 + s);
}

export const secondsToHours = (s: number) => Math.round((s / 3600) * 10) / 10;
