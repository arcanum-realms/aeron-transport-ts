// Regression tests of test/support/Allocation.ts: it counted minor collections only, so a loop that allocated one heap
// number (16 bytes) per iteration passed whenever the young generation was larger than its garbage.
import { describe, expect, it } from 'vitest';
import { expectNoAllocation } from '../../support/Allocation.js';

// after the import of the helper, which allows the intrinsics
const deoptimize = new Function('f', '%DeoptimizeFunction(f);') as (f: unknown) => void;

const SPOILED_ITERATIONS = 500_000;
/** How many measured runs of `keptUnoptimised` are still to be spoiled. */
let spoil = 0;
let retained: number[][] = [];

/**
 * Allocates nothing, except in its first `spoil` measured runs: those leave the function unoptimised and retain 8 MB, as
 * an attempt that the optimising compiler had not reached yet did.
 */
function keptUnoptimised(n: number): void {
    for (let i = 0; i < n; i++) {
        small = (small + i) & 0xffff;
    }
    if (SPOILED_ITERATIONS === n && spoil > 0) {
        spoil--;
        for (let i = 0; i < 1_000; i++) {
            retained.push(new Array<number>(1_000).fill(i));
        }
        deoptimize(keptUnoptimised);
    }
}

/** Allocates nothing and is never left optimised by a measured run. */
function neverOptimised(n: number): void {
    for (let i = 0; i < n; i++) {
        small = (small + i) & 0xffff;
    }
    if (SPOILED_ITERATIONS === n) {
        deoptimize(neverOptimised);
    }
}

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

    it('anAttemptThatDidNotRunOptimisedDecidesNothingRegression', async () => {
        for (let i = 0; i < 5; i++) {
            spoil = 2;
            retained = [];
            await expectNoAllocation(keptUnoptimised, SPOILED_ITERATIONS);
            expect(spoil, `time ${i}`).toBe(0);
        }
        retained = [];
    });

    it('aMeasuredFunctionWithoutALoopOfItsOwnIsRefusedRegression', async () => {
        // the loop of the callee ran in a lower tier, where a double that crosses a call is a heap number, until V8 replaced it
        await expect(expectNoAllocation((n) => allocatesNothing(n))).rejects.toThrow(/no loop of its own/);
        await expect(expectNoAllocation((n) => boxesOneNumber(n), 300_000, 1)).rejects.toThrow(/no loop of its own/);
    });

    it('aLoopThatIsNeverOptimisedFailsAndSaysSoRegression', async () => {
        await expect(expectNoAllocation(neverOptimised, SPOILED_ITERATIONS)).rejects.toThrow(/never ran optimised/);
    });
});
