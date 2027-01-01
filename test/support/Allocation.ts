// Allocation checks for the hot path tests (spec 5.3), over a long loop. Where no heap number is allowed, a run must see
// no collection at all, and the young generation must have grown by no more than the residue of the measurement: what a
// loop allocates stays there until a collection, and a young generation larger than its garbage hides it from a count of
// collections (16 MB holds one heap number for each of 500,000 iterations). Where heap numbers are allowed, the bytes
// allocated are compared with those of a control loop (see measure): not the number of collections, which depends on
// the size of the young generation. Used by test/extra/agrona/HotPathAllocationTest and
// test/extra/client/protocol/FlyweightsHotPathAllocationTest among others.
// A loop whose state grows passes a `restart` (see expectNoAllocation). The standing check that it does (spec 5.3):
// `SPOIL_ALLOCATION_ATTEMPTS=1 npx vitest run --project parallel <the files that use this helper>`, all green.
// V8 boxes a number outside the 32-bit small integers (a long above 2^31, a double) in a heap number whenever it is
// passed to or returned from a call that is not inlined; no JS code can avoid that, so a loop may be allowed a number
// of heap numbers per iteration, measured against a control loop that allocates exactly one per iteration.
import { PerformanceObserver, constants } from 'node:perf_hooks';
import v8 from 'node:v8';
import { expect, vi } from 'vitest';
import vm from 'node:vm';
import { Session } from 'node:inspector/promises';

// A calibrated test runs the control until it has resolution and then the loop up to MAX_ATTEMPTS times; on a loaded
// host that can pass the 10 s default, which would turn a retry that rescued the test into a timeout. Under full-suite
// load the 32M-iteration LargePosition cases with 6 attempts can pass 60 s, hence 180 s.
vi.setConfig({ testTimeout: 180_000 });

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
v8.setFlagsFromString('--allow-natives-syntax');
const prepareForOptimization = new Function('f', '%PrepareFunctionForOptimization(f);') as (f: unknown) => void;
const optimizeOnNextCall = new Function('f', '%OptimizeFunctionOnNextCall(f);') as (f: unknown) => void;
const optimizationStatus = new Function('f', 'return %GetOptimizationStatus(f);') as (f: unknown) => number;
// whether the next call of `f` runs its TurboFan code: the same on every node, unlike the bits of the status
const isOptimized = new Function('f', 'return %ActiveTierIsTurbofan(f);') as (f: unknown) => boolean;

export const ITERATIONS = 2_000_000;
const WARM_UP = 100_000;
/** The pause after the warm up that lets a starved background compile finish (see measure). */
const SETTLE_MS = 10;

type Collection = { detail?: { kind: number } };

/** The most rounds `settleUntilQuiet` runs. */
const MAX_SETTLE_ROUNDS = 40;

/**
 * Warms the loop up until it is in its steady state (issue #46). On a loaded host the optimizing compiler's background
 * thread can take far longer than SETTLE_MS to install the code of a long loop, and a loop that runs in a lower tier
 * boxes numbers and collects garbage that is not the optimized code's own (the LargePosition cases, whose positions
 * are outside the 31-bit small integers, then counted a constant 4 collections on every attempt). A round of `warmUp`
 * iterations that causes no minor collection means the optimized code is the code that runs. The wait is bounded by
 * rounds, not by time, and a loop that really allocates is never quiet: it goes on to the measurement, which fails it.
 */
async function settleUntilQuiet(run: (iterations: number) => void, warmUp: number): Promise<number> {
    for (let round = 0; round < MAX_SETTLE_ROUNDS; round++) {
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
        const observer = new PerformanceObserver(() => {});
        observer.observe({ entryTypes: ['gc'] });
        await new Promise((resolve) => setImmediate(resolve));
        observer.takeRecords();
        run(warmUp);
        await new Promise((resolve) => setImmediate(resolve));
        const collections = observer
            .takeRecords()
            .filter((e) => (e as unknown as Collection).detail?.kind === constants.NODE_PERFORMANCE_GC_MINOR).length;
        observer.disconnect();
        if (0 === collections) {
            return round;
        }
    }
    return MAX_SETTLE_ROUNDS;
}

/** The bytes in the young generation: what a loop allocates stays there until a collection. */
function youngBytes(): number {
    let bytes = 0;
    for (const space of v8.getHeapSpaceStatistics()) {
        if ('new_space' === space.space_name || 'new_large_object_space' === space.space_name) {
            bytes += space.space_used_size;
        }
    }
    return bytes;
}

type YoungSpaces = { heapSpaceStatistics: { spaceName: string; spaceUsedSize: number }[] };

/** The bytes in the young generation in the statistics of a collection. */
function youngBytesOf({ heapSpaceStatistics }: YoungSpaces): number {
    let bytes = 0;
    for (const { spaceName, spaceUsedSize } of heapSpaceStatistics) {
        if ('new_space' === spaceName || 'new_large_object_space' === spaceName) {
            bytes += spaceUsedSize;
        }
    }
    return bytes;
}

/** Whether the measurement in progress is to be lost to a collection from outside the loop (see SPOILED_ATTEMPTS). */
let spoiling = false;

/**
 * The minor collections, the bytes allocated in the young generation, its growth and of the whole heap while `run(iterations)` runs, after a warm up.
 *
 * The warm up scales with the measured iterations (an eighth of them, between 1,000 and WARM_UP): a caller with few,
 * expensive iterations (fragmented or interleaved reassembly) would otherwise spend more time warming up than
 * measuring, while the optimizer needs only a few thousand iterations to compile the loop.
 *
 * `optimized` says whether `run` had its TurboFan code before and after the measured call. If not, the numbers are those
 * of a lower tier, which boxes, and say nothing about the code (see measureOptimized).
 */
export async function measure(
    run: (iterations: number) => void,
    iterations: number,
    settle = false,
    extraWarmUps = 0,
): Promise<{
    optimized: boolean;
    collections: number;
    allCollections: number;
    allocated: number;
    youngGrowth: number;
    heapGrowth: number;
    detail: string;
}> {
    const warmUp = Math.min(WARM_UP, Math.max(1_000, iterations >> 3));
    // Force a synchronous TurboFan compile of `run` before it is measured. Left to the JIT, the loop tiers up through
    // Maglev and on-stack replacement on a background thread: on a loaded host (vitest runs the test files in parallel)
    // the measured call could then run, wholly or partly, in a lower tier that boxes numbers above 2^31 and causes
    // collections that are not the code's own (issues #33, #46). `%OptimizeFunctionOnNextCall` compiles on the calling
    // thread at the next call, so the measured code does not depend on timing.
    prepareForOptimization(run);
    run(warmUp);
    run(warmUp);
    optimizeOnNextCall(run);
    run(warmUp);
    // after an attempt that did not run optimised: more calls for the type feedback, then compile again
    for (let round = 0; round < extraWarmUps; round++) {
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
        prepareForOptimization(run);
        run(warmUp);
        optimizeOnNextCall(run);
        run(warmUp);
    }
    const statusAfterCompile = optimizationStatus(run);
    const settleRounds = settle ? await settleUntilQuiet(run, warmUp) : 0;

    const observer = new PerformanceObserver(() => {});
    observer.observe({ entryTypes: ['gc'] });
    gc();
    // Let the event loop deliver the forced collection (and any other pending work) first, then drop everything seen so
    // far, so that only collections after this point are counted. The second yield flushes what the first one caused.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    observer.takeRecords();
    const before = process.memoryUsage().heapUsed;
    const youngBefore = youngBytes();
    const optimizedBefore = isOptimized(run);
    const profiler = new v8.GCProfiler();
    profiler.start();
    if (spoiling) {
        gc();
    }

    run(iterations);

    const youngAfter = youngBytes();
    const youngGrowth = youngAfter - youngBefore;
    const heapGrowth = process.memoryUsage().heapUsed - before;
    const optimized = optimizedBefore && isOptimized(run);
    // what was allocated before each collection and after the last one: unlike the number of collections, this does not
    // depend on the size of the young generation, which V8 changes between two measurements
    let allocated = 0;
    let youngLast = youngBefore;
    for (const { beforeGC, afterGC } of profiler.stop().statistics) {
        allocated += youngBytesOf(beforeGC) - youngLast;
        youngLast = youngBytesOf(afterGC);
    }
    allocated += youngAfter - youngLast;
    await new Promise((resolve) => setImmediate(resolve));
    const kinds = observer.takeRecords().map((e) => (e as unknown as Collection).detail?.kind);
    const collections = kinds.filter((kind) => kind === constants.NODE_PERFORMANCE_GC_MINOR).length;
    // a collection of either generation gives garbage back, so the heap growth of such a run says nothing
    const allCollections = kinds.filter(
        (kind) => kind === constants.NODE_PERFORMANCE_GC_MINOR || kind === constants.NODE_PERFORMANCE_GC_MAJOR,
    ).length;
    observer.disconnect();
    // the optimization status (a %GetOptimizationStatus bit field) after the forced compile and after the measured run,
    // so that a failure under load says which tier the loop ran in (issue #46)
    const detail = `status 0x${statusAfterCompile.toString(16)}/0x${optimizationStatus(run).toString(16)}, settle ${settleRounds}`;
    return { optimized, collections, allCollections, allocated, youngGrowth, heapGrowth, detail };
}

let boxed = 0;

/** A loop that allocates exactly one heap number per iteration (a double stored in a closure variable). */
export function control(n: number): number {
    for (let i = 0; i < n; i++) {
        boxed = i + 0.5;
    }
    return boxed;
}

type ProfileNode = {
    callFrame: { functionName: string; url: string; lineNumber: number };
    selfSize: number;
    children: ProfileNode[];
};

/** How many allocation sites a failure names. */
const MAX_SITES = 8;

/**
 * The call sites that allocated most while `run(iterations)` ran, from V8's sampling heap profiler, garbage included,
 * so that an allocation failure names where the loop allocates (a failure seen only on CI cannot be profiled locally).
 * Each site is its innermost three frames and the sampled bytes.
 */
async function allocationSites(run: (iterations: number) => void, iterations: number): Promise<string> {
    const session = new Session();
    session.connect();
    try {
        await session.post('HeapProfiler.enable');
        await session.post('HeapProfiler.startSampling', {
            samplingInterval: 512,
            includeObjectsCollectedByMajorGC: true,
            includeObjectsCollectedByMinorGC: true,
        });
        run(iterations);
        const { profile } = (await session.post('HeapProfiler.stopSampling')) as { profile: { head: ProfileNode } };
        const sites = new Map<string, number>();
        const walk = (node: ProfileNode, stack: string[]): void => {
            const f = node.callFrame;
            const frame = `${f.functionName || '(anonymous)'} ${f.url.split('/').pop() ?? ''}:${f.lineNumber + 1}`;
            const frames = [...stack, frame];
            if (node.selfSize > 0) {
                const site = frames.slice(-3).reverse().join(' < ');
                sites.set(site, (sites.get(site) ?? 0) + node.selfSize);
            }
            for (const child of node.children) {
                walk(child, frames);
            }
        };
        walk(profile.head, []);
        return [...sites]
            .sort((a, b) => b[1] - a[1])
            .slice(0, MAX_SITES)
            .map(([site, bytes]) => `${bytes} B at ${site}`)
            .join('; ');
    } finally {
        await session.post('HeapProfiler.disable');
        session.disconnect();
    }
}

/** The most attempts in a row that may fail to run optimised. */
const MAX_UNOPTIMIZED = 10;

/**
 * The first measurement of `run` that ran optimised. An attempt that did not (a background compile still in flight, a
 * deoptimisation in the measured call) decides nothing, neither a pass nor retained memory: it is repeated after more
 * warm up. A loop that is never optimised fails.
 */
async function measureOptimized(
    run: (iterations: number) => void,
    iterations: number,
    settle: boolean,
    attempts: string[],
    restart?: () => void,
): Promise<Awaited<ReturnType<typeof measure>>> {
    for (let extraWarmUps = 0; extraWarmUps < MAX_UNOPTIMIZED; extraWarmUps++) {
        restart?.();
        const measured = await measure(run, iterations, settle, extraWarmUps);
        if (measured.optimized) {
            return measured;
        }
        attempts.push(`not optimised: ${measured.collections} collections, ${measured.detail}`);
    }
    expect.fail(`the loop never ran optimised over ${iterations} iterations; attempts ${attempts.join('; ')}`);
}

const MAX_CALIBRATED_ITERATIONS = 32_000_000;
const MIN_CONTROL_COLLECTIONS = 16;
/** What a loop may allocate beside its heap numbers, as a part of the control's bytes (a rotation of the log makes a few). */
const CONTROL_SLACK = 1 / 8;
export const MAX_ATTEMPTS = 6;
/**
 * The check against tests whose state goes on from one attempt to the next (issue #92), off by default: with the
 * environment variable `SPOIL_ALLOCATION_ATTEMPTS` set, every check of `expectNoAllocation` loses all its attempts but
 * the last: each of them sees a full collection inside the measured window and does not count. A loop that only passes
 * from its first state then fails, unless its `restart` puts it back.
 */
const SPOILED_ATTEMPTS = process.env['SPOIL_ALLOCATION_ATTEMPTS'] ? MAX_ATTEMPTS - 1 : 0;

/**
 * An eighth of a heap number: a loop that allocates a number in only some of its iterations is seen too. Loops that
 * allocate nothing measured below 1.8 bytes per iteration.
 *
 * What still passes, with the residue below: a number in one of 10 iterations at every count, in one of 3 at 30,000
 * iterations (in one of 5 it is seen at 500,000), and a single array of 1 MB in 500,000 iterations. Only the young
 * generation is counted: what V8 puts straight into the old generation is not seen. A loop that may do either needs a
 * test of its own.
 */
const MAX_BYTES_PER_ITERATION = 2;
/**
 * What the observer and the event loop may leave beside a loop, and no more than RESIDUE_BYTES_PER_ITERATION for a short
 * one, so that the residue cannot hide what a short loop allocates.
 */
const MAX_RESIDUE = 256 * 1024;
const RESIDUE_BYTES_PER_ITERATION = 4;

/** The most the young generation may grow over `iterations` of a loop that allocates nothing and that no collection interrupted. */
function maxYoungGrowth(iterations: number): number {
    return iterations * MAX_BYTES_PER_ITERATION + Math.min(MAX_RESIDUE, iterations * RESIDUE_BYTES_PER_ITERATION);
}

/** A failed attempt that grew the heap by more than this (or twice the control's growth) retained what it allocated. */
const MIN_RETAINED_HEAP_GROWTH = 4 * 1024 * 1024;

/**
 * Measures `run(n)` up to MAX_ATTEMPTS times, stopping at the first measurement that passes, and returns whether one did.
 *
 * With `maxAllocated` (heap numbers are allowed) an attempt passes when it allocated at most that many bytes. Never the
 * number of collections: V8 halves the young generation at a full collection after a slow phase, and a loop whose garbage all
 * dies does not grow it again, so that the same garbage is then twice the collections of the control, on every attempt.
 * Without it (no heap number is allowed) an attempt must have had no collection at all and have grown the heap by no more
 * than `maxYoungGrowth`: the count alone does not see garbage that fits in the young generation, and a collection hides how
 * much there was.
 *
 * Why one passing attempt is enough: what is measured is the loop's own garbage plus noise from outside it (a scavenge
 * triggered by vitest's worker RPC, the observer's own delivery, the gaps around the loop, a loaded host). Noise can only
 * add collections and heap, never remove them from a run that no collection interrupted. A loop that allocates does so on
 * every attempt, so repeating cannot hide it; the bound itself is not loosened.
 *
 * A loop that RETAINS what it allocates is the exception: once the young generation has grown around the retained
 * objects, a repeat can see fewer or no minor collections. So a failed attempt with collections whose heap growth exceeds
 * `retainedGrowth` (the garbage a clean loop could leave is far below it) is final, and is never repeated.
 */
async function measureAttempts(
    run: (iterations: number) => void,
    n: number,
    maxAllocated: number | null,
    retainedGrowth: number,
    attempts: string[],
    restart?: () => void,
): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const spoiled = attempt < SPOILED_ATTEMPTS;
        spoiling = spoiled;
        const { collections, allCollections, allocated, youngGrowth, heapGrowth, detail } = await measureOptimized(
            run,
            n,
            null === maxAllocated,
            attempts,
            restart,
        );
        spoiling = false;
        // the detail of every attempt goes into the failure message (issue #42): a flake under load names its numbers
        attempts.push(
            `#${attempt + 1}: ${allocated} B allocated, ${collections} collections, heap growth ${heapGrowth} B (young ${youngGrowth} B), ${detail}`,
        );
        if (spoiled) {
            continue;
        }
        if (
            null === maxAllocated ? 0 === allCollections && youngGrowth <= maxYoungGrowth(n) : allocated <= maxAllocated
        ) {
            return true;
        }
        if (collections > 1 && heapGrowth > retainedGrowth) {
            break;
        }
    }
    // as every measurement: a profile of the state that the attempts left would show what they had grown past 2^31
    restart?.();
    attempts.push(`allocation sites: ${await allocationSites(run, n)}`);
    return false;
}

/**
 * Fails a measured function that has no loop in its source: `(n) => body(buffer, n)`. The helper has `run` optimised and
 * checks that, and knows nothing of a loop in a function that it calls. That one runs in the tier V8 has it in at the time,
 * where every double that crosses a call is a heap number, until a background compile replaces it: 6 of 160 processes failed.
 */
function expectLoopOfItsOwn(run: (iterations: number) => void): void {
    if (!/\b(?:for|while)\b/.test(Function.prototype.toString.call(run))) {
        expect.fail(
            `the measured function has no loop of its own, so that the tier of its loop is not known: ${String(run)}`,
        );
    }
}

/**
 * Runs the loop and expects it to allocate at most `heapNumbers` heap numbers per iteration: when 0, in one attempt
 * no collection and a young generation that grew by no more than `maxYoungGrowth`. An attempt that did not run optimised counts for
 * neither and is repeated (see measureOptimized). Otherwise the iteration count is doubled until the control loop (one heap number per
 * iteration) causes at least 16 minor collections, so that the comparison has resolution, and the loop must allocate no
 * more than `heapNumbers` times the control's bytes, plus an eighth of them. The loop is measured up to 6 times and one
 * must pass (see measureAttempts); the control is measured once.
 *
 * `restart` puts the state of the loop back to its start, before the warm up of every measurement. A loop that advances a
 * clock or a position needs it: without it each attempt goes on where the last one stopped, and past 2^31 every such value
 * that crosses a call is a heap number (spec D127). One attempt lost to a collection from outside then failed them all (issue #92).
 */
export async function expectNoAllocation(
    run: (iterations: number) => void,
    iterations = ITERATIONS,
    heapNumbers = 0,
    restart?: () => void,
): Promise<void> {
    expectLoopOfItsOwn(run);
    if (0 === heapNumbers) {
        const attempts: string[] = [];
        const passed = await measureAttempts(run, iterations, null, MIN_RETAINED_HEAP_GROWTH, attempts, restart);
        expect(
            passed,
            `allocation over ${iterations} iterations (no collection and at most ${maxYoungGrowth(iterations)} B of young generation growth); attempts ${attempts.join('; ')}`,
        ).toBe(true);
        return;
    }

    let n = iterations;
    let measured = await measureOptimized(control, n, false, []);
    while (measured.collections < MIN_CONTROL_COLLECTIONS && n < MAX_CALIBRATED_ITERATIONS) {
        n = Math.min(n * 2, MAX_CALIBRATED_ITERATIONS);
        measured = await measureOptimized(control, n, false, []);
    }
    expect(measured.collections, 'minor collections of the control').toBeGreaterThan(0);

    const maxAllocated = measured.allocated * (heapNumbers + CONTROL_SLACK);
    const attempts: string[] = [];
    const passed = await measureAttempts(
        run,
        n,
        maxAllocated,
        Math.max(MIN_RETAINED_HEAP_GROWTH, 2 * measured.heapGrowth),
        attempts,
        restart,
    );
    expect(
        passed,
        `allocation over ${n} iterations (at most ${maxAllocated} B; the control ${measured.allocated} B in ${measured.collections} minor collections); attempts ${attempts.join('; ')}`,
    ).toBe(true);
}
