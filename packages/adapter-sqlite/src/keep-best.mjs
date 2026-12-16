/** @template T @param {T[]} heap @param {T} item @param {number} depth @param {(a: T, b: T) => number} order */
export function keepBest(heap, item, depth, order) {
  // The worst retained candidate is at the root.
  if (heap.length < depth) {
    let index = heap.length;
    heap.push(item);
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (order(item, heap[parent]) <= 0) break;
      heap[index] = heap[parent];
      index = parent;
    }
    heap[index] = item;
  } else if (order(item, heap[0]) < 0) {
    let index = 0;
    while (2 * index + 1 < heap.length) {
      const left = 2 * index + 1;
      const right = left + 1;
      const child = right < heap.length && order(heap[right], heap[left]) > 0 ? right : left;
      if (order(heap[child], item) <= 0) break;
      heap[index] = heap[child];
      index = child;
    }
    heap[index] = item;
  }
}
