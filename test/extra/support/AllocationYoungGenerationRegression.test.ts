// Regression of test/support/Allocation.ts: a loop that allocates one heap number per iteration, and is allowed one, passes
// whatever the size of the young generation. The helper compared the numbers of collections, and V8 shrinks the young
// generation at a full collection after a slow phase: on a loaded host ImageAllocationTest then counted 40 collections against
// 18 of the control, on every attempt, for the same bytes. In a file of its own, as the state is that of the process.
import v8 from 'node:v8';
import { expect, it } from 'vitest';
import { expectNoAllocation, measure } from '../../support/Allocation.js';

const ITERATIONS = 300_000;
/** The warm up calls of the helper are at most this long; the measured ones are longer. */
const MAX_WARM_UP = 100_000;
/** A call this slow that allocates next to nothing is below the allocation rate at which V8 shrinks the young generation. */
const SLOW_MS = 700;
/** The most arrays that `growYoungGeneration` keeps, about 100 MB. */
const MAX_KEPT = 100_000;

let boxed = 0;

/** A loop that allocates `numbers` heap numbers per iteration, after a slow warm up. */
function slowlyWarmedUp(numbers: number): (n: number) => void {
    return (n) => {
        const slow = n <= MAX_WARM_UP;
        const count = slow ? 1000 : n * numbers;
        for (let i = 0; i < count; i++) {
            boxed = i + 0.5;
        }
        const end = slow ? performance.now() + SLOW_MS : 0;
        while (slow && performance.now() < end) {
            // the slow phase
        }
    };
}

function capacity(): number {
    const space = v8.getHeapSpaceStatistics().find((s) => 'new_space' === s.space_name);
    return undefined === space ? 0 : space.space_used_size + space.space_available_size;
}

/**
 * Doubles the young generation with objects that survive, and stops there: the survivors that V8 has counted by then do not
 * suffice to grow it again after the next shrink.
 */
function growYoungGeneration(): void {
    const start = capacity();
    const kept: number[][] = [];
    while (capacity() < 1.9 * start && kept.length < MAX_KEPT) {
        for (let i = 0; i < 100; i++) {
            kept.push(new Array<number>(128).fill(i));
        }
    }
}

it('the size of the young generation does not decide Regression', async () => {
    await measure(slowlyWarmedUp(1), ITERATIONS);
    await measure(slowlyWarmedUp(1), ITERATIONS);
    growYoungGeneration();
    await expectNoAllocation(slowlyWarmedUp(1), ITERATIONS, 1);

    growYoungGeneration();
    await expect(expectNoAllocation(slowlyWarmedUp(2), ITERATIONS, 1)).rejects.toThrow(/allocation over/);
    expect(boxed).toBeGreaterThan(0);
}, 180_000);
