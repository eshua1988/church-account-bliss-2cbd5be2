/** Preserve the previous list when a polling response contains identical transactions. */
export const retainEqualSnapshot = <T>(previous: T[], next: T[]): T[] =>
  JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
