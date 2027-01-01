// Regression tests of test/support/Allocation.ts: it counted minor collections only, so a loop that allocated one heap
// number (16 bytes) per iteration passed whenever the young generation was larger than its garbage.
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { expectNoAllocation } from '../../support/Allocation.js';

// after the import of the helper, which allows the intrinsics
const deoptimize = new Function('f', '%DeoptimizeFunction(f);') as (f: unknown) => void;

const gc = vm.runInNewContext('gc') as () => void;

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

const CLOCK_ITERATIONS = 2_000_000;
let nowNs = 0;
let lastNs = 0;
let collectionsToAdd = 0;

/**
 * Keeps a time that it advances by 600 ns: no allocation below 2^31, which one measurement does not reach, and heap numbers
 * above. Its first `collectionsToAdd` measured runs see a collection that is not their own.
 */
function keepsTheTime(n: number): void {
    for (let i = 0; i < n; i++) {
        nowNs += 600;
        lastNs = nowNs;
    }
    endOfRun(n);
}

/** Collects in the warm ups too, so that a measured run is not deoptimised by a branch that it had not seen. */
function endOfRun(n: number): void {
    if (collectionsToAdd > 0) {
        gc();
        collectionsToAdd -= CLOCK_ITERATIONS === n ? 1 : 0;
    }
}

let sinceRestart = 0;

/** Allocates one heap number per iteration, and counts its iterations since the last restart. */
function boxesAndCounts(n: number): void {
    for (let i = 0; i < n; i++) {
        boxed = i + 0.5;
    }
    sinceRestart += n;
}

/** The helper as it is loaded with this value of `SPOIL_ALLOCATION_ATTEMPTS`, which it reads once. */
async function helperWith(spoilAttempts: string): Promise<typeof import('../../support/Allocation.js')> {
    vi.stubEnv('SPOIL_ALLOCATION_ATTEMPTS', spoilAttempts);
    vi.resetModules();
    try {
        return await import('../../support/Allocation.js');
    } finally {
        vi.unstubAllEnvs();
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

    it('everyAttemptStartsFromTheRestartedStateRegression', async () => {
        nowNs = 0;
        collectionsToAdd = 5; // all attempts but the last
        await expectNoAllocation(keepsTheTime, CLOCK_ITERATIONS, 0, () => {
            nowNs = 0;
        });
        expect(collectionsToAdd).toBe(0);
        expect(lastNs).toBeLessThan(2 ** 31);

        // and the check still sees the heap numbers of a loop that starts above 2^31
        await expect(
            expectNoAllocation(keepsTheTime, CLOCK_ITERATIONS, 0, () => {
                nowNs = 2 ** 31;
            }),
        ).rejects.toThrow(/allocat/);
    });

    it('theProfileOfAFailureStartsFromTheRestartedStateRegression', async () => {
        const iterations = 300_000;
        await expect(
            expectNoAllocation(boxesAndCounts, iterations, 0, () => {
                sinceRestart = 0;
            }),
        ).rejects.toThrow(/allocation sites/);
        // only the profiled run, and not on from the last attempt and its warm ups
        expect(sinceRestart).toBe(iterations);
    });

    it('spoilAllocationAttemptsLosesEveryAttemptButTheLastRegression', async () => {
        const plain = await helperWith('');
        const spoiling = await helperWith('1');
        let restarts = 0;
        const count = (): void => {
            restarts++;
        };

        await plain.expectNoAllocation(allocatesNothing, SPOILED_ITERATIONS, 0, count);
        expect(restarts).toBeLessThan(plain.MAX_ATTEMPTS);
        restarts = 0;
        await spoiling.expectNoAllocation(allocatesNothing, SPOILED_ITERATIONS, 0, count);
        expect(restarts).toBeGreaterThanOrEqual(spoiling.MAX_ATTEMPTS);

        // and a loop that passes from its first state only fails: what the check is for (issue #92)
        nowNs = 0;
        await expect(spoiling.expectNoAllocation(keepsTheTime, CLOCK_ITERATIONS)).rejects.toThrow(/allocat/);
    });

    it('aLoopThatIsNeverOptimisedFailsAndSaysSoRegression', async () => {
        await expect(expectNoAllocation(neverOptimised, SPOILED_ITERATIONS)).rejects.toThrow(/never ran optimised/);
    });
});
