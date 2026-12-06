/** Apply the approved multipliers to the four release-66 purchase prices. */
export function scaleLateTierPrices(
  [tier2, tier3, tier4, tier5]: readonly [number, number, number, number],
): [number, number, number, number] {
  return [tier2, tier3, tier4 * 3, tier5 * 5];
}
