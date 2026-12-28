// Port-only (spec D17): the monotonic clock of `System.nanoTime()` as the two int halves of a Java long, with no heap
// object. `now[0] = process.hrtime.bigint()` is the one form of a nanosecond clock that V8 compiles without one on every
// supported node: the BigInt is stored as a machine word. `performance.now()` returns a heap number (16 bytes) in
// TurboFan code of node 22 and in any code that does not inline it (node 25 and 26).

const now = new BigInt64Array(1);
const halves = new Int32Array(now.buffer);

/** The index of the low half in the platform's order. */
const LOW = 1 === new Uint8Array(new Uint16Array([1]).buffer)[0] ? 0 : 1;
const HIGH = 1 - LOW;

/**
 * Reads the monotonic clock into the halves that `nanosLow` and `nanosHigh` answer. The result of `hrtime.bigint()` is
 * stored at once: kept, passed or returned it would be allocated.
 */
export function readMonotonicNanos(): void {
    now[0] = process.hrtime.bigint();
}

/** The low half of the last read, unsigned. */
export function nanosLow(): number {
    return (halves[LOW] as number) >>> 0;
}

/** The high half of the last read, signed. */
export function nanosHigh(): number {
    return halves[HIGH] as number;
}
