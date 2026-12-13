

type DailyPoint = { day: string; value: number | null };

/** Coordinates encode only returned values. Nulls start a new subpath instead of interpolating gaps. */
export function linePath(points: DailyPoint[], x: (point: DailyPoint) => number, y: (value: number) => number): string {
  let previousDay: string | null = null;
  let open = false;
  return points.map((point) => {
    if (point.value === null) { open = false; previousDay = null; return ''; }
    if (previousDay !== null && Date.parse(point.day) - Date.parse(previousDay) !== 86_400_000) open = false;
    const command = open ? 'L' : 'M'; open = true; previousDay = point.day;
    return `${command}${x(point)},${y(point.value)}`;
  }).join(' ');
}

/** Fill each observed daily run to zero; never bridge a missing day or interval. */
export function filledPath(points: DailyPoint[], x: (point: DailyPoint) => number, y: (value: number) => number, zero: number): string {
  let path = '', lastX = 0, previousDay: string | null = null;
  const close = () => { if (previousDay !== null) path += ` L${lastX},${zero} Z`; previousDay = null; };
  for (const point of points) {
    if (point.value === null) { close(); continue; }
    if (previousDay !== null && Date.parse(point.day) - Date.parse(previousDay) !== 86_400_000) close();
    const currentX = x(point);
    if (previousDay === null) path += ` M${currentX},${zero}`;
    path += ` L${currentX},${y(point.value)}`;
    lastX = currentX; previousDay = point.day;
  }
  close();
  return path;
}

 
export function isolatedIndexes(values: readonly (number | null)[]): number[] {
  return values.flatMap((value, index) => value !== null && values[index - 1] == null && values[index + 1] == null ? [index] : []);
}
