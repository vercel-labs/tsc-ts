/**
 * Stable merge sort of `items` in place, by `compare`: O(n log n) comparisons and O(n) items of
 * scratch space. The compiler's unordered lists use this instead of `Array.prototype.sort` with a
 * comparator, which does not stay strict-clean under scriptc, and its cost must not grow with the
 * square of a list length the way an insertion sort's does.
 */
export function sortStable<T>(items: T[], compare: (a: T, b: T) => number): void {
  const length = items.length;
  if (length < 2) return;
  const scratch = items.slice();
  for (let width = 1; width < length; width *= 2) {
    for (let start = 0; start < length; start += width * 2) {
      const middle = start + width < length ? start + width : length;
      const end = start + width * 2 < length ? start + width * 2 : length;
      let left = start;
      let right = middle;
      let out = start;
      while (left < middle && right < end) {
        if (compare(items[left]!, items[right]!) <= 0) {
          scratch[out] = items[left]!;
          left++;
        } else {
          scratch[out] = items[right]!;
          right++;
        }
        out++;
      }
      while (left < middle) {
        scratch[out] = items[left]!;
        left++;
        out++;
      }
      while (right < end) {
        scratch[out] = items[right]!;
        right++;
        out++;
      }
    }
    for (let i = 0; i < length; i++) items[i] = scratch[i]!;
  }
}
