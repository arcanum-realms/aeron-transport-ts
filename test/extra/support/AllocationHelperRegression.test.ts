// Regression tests of test/support/Allocation.ts: it counted minor collections only, so a loop that allocated one heap
// number (16 bytes) per iteration passed whenever the young generation was larger than its garbage.
import { describe, expect, it } from 'vitest';
import { expectNoAllocation } from '../../support/Allocation.js';

/** The attempts of one test: each must give the same verdict. */
const TIMES = 20;

let boxed = 0;
let small = 0;

/** One boxed number per call: a double stored in a module variable is a new heap number. */
function boxesOneNumber(n: number): void {
    for (let i = 0; i < n; i++) {
        boxed = i + 0.5;
    }
}

/** One boxed number in every second call: 8 bytes per iteration. */
function boxesEverySecondTime(n: number): void {
    for (let i = 0; i < n; i++) {
        if (0 === (i & 1)) {
            boxed = i + 0.5;
        }
    }
}

function allocatesNothing(n: number): void {
    for (let i = 0; i < n; i++) {
        small = (small + i) & 0xffff;
    }
}

describe('AllocationHelperRegression', () => {
    // 30,000 is the smallest count a caller uses; 500,000 (8 MB) fits a young generation, 2,000,000 (32 MB) often not
    it.each([30_000, 100_000, 500_000, 1_000_000, 2_000_000])(
        'aLoopThatBoxesOneNumberPerIterationFailsEveryTimeRegression with %i iterations',
        async (iterations) => {
            for (let i = 0; i < TIMES; i++) {
                await expect(expectNoAllocation(boxesOneNumber, iterations), `time ${i}`).rejects.toThrow(
                    /allocat|minor collections/,
                );
            }
            expect(boxed).toBeGreaterThan(0);
        },
    );

    it.each([30_000, 300_000, 2_000_000])(
        'aLoopThatBoxesOneNumberEverySecondIterationFailsEveryTimeRegression with %i iterations',
        async (iterations) => {
            for (let i = 0; i < TIMES; i++) {
                await expect(expectNoAllocation(boxesEverySecondTime, iterations), `time ${i}`).rejects.toThrow(
                    /allocat|minor collections/,
                );
            }
        },
    );

    it.each([30_000, 500_000, 2_000_000])(
        'aLoopThatAllocatesNothingPassesEveryTimeRegression with %i iterations',
        async (iterations) => {
            for (let i = 0; i < TIMES; i++) {
                await expectNoAllocation(allocatesNothing, iterations);
            }
            expect(small).toBeGreaterThanOrEqual(0);
        },
    );
});
