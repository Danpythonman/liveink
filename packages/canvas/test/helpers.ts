export function stroke(x: number, y: number, color = '#000') {
  return { type: 'stroke' as const, color, width: 4, points: [x, y, x + 10, y + 5, x + 20, y + 3] };
}
export const snapshot = (m: { toJSON(w: number, h: number): unknown }) => JSON.stringify(m.toJSON(1600, 1000));
