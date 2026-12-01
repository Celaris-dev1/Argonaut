// math.ts — deliberately buggy: add() multiplies instead of adding.
export function add(a: number, b: number): number {
  return a * b;
}

export function sub(a: number, b: number): number {
  return a - b;
}
