/** Player-view inputs and rows are ordered, plain projection data. */
export function sameViewValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((item, index) => sameViewValue(item, right[index]));
  }
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
  const keys = Object.keys(a), other = Object.keys(b);
  return keys.length === other.length && keys.every((key, index) =>
    key === other[index] && sameViewValue(a[key], b[key]));
}

/** Keep the published array and rows when their ordered values still match. */
export function projectViewRows<T>(
  previous: T[] | undefined,
  length: number,
  row: (index: number, old: T | undefined) => T,
): T[] {
  let next = previous?.length === length ? undefined : new Array<T>(length);
  for (let index = 0; index < length; index++) {
    const old = previous?.[index], value = row(index, old);
    if (!next && value !== old) next = previous!.slice(0, index);
    if (next) next[index] = value;
  }
  return next ?? previous!;
}
