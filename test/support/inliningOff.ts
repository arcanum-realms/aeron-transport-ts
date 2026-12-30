// Turns V8's inlining off (spec D127) and makes sure that it is off: V8 ignores a flag that it does not know without a
// word, and every test of allocations without inlining would then pass for the wrong reason.
import v8 from 'node:v8';

const FLAG = '--max-inlined-bytecode-size-cumulative=0';

/** Calls of the check: the young generation holds their heap numbers without a collection. */
const CALLS = 5_000;
/** The runs that count, of at most MAX_RUNS. */
const QUALIFYING_RUNS = 5;
const MAX_RUNS = 30;

export function turnInliningOff(): void {
    v8.setFlagsFromString(FLAG);
    v8.setFlagsFromString('--allow-natives-syntax');
    const prepare = new Function('f', '%PrepareFunctionForOptimization(f);') as (f: unknown) => void;
    const optimize = new Function('f', '%OptimizeFunctionOnNextCall(f);') as (f: unknown) => void;
    const isOptimized = new Function('f', 'return %ActiveTierIsTurbofan(f);') as (f: unknown) => boolean;
    const awaitCompiler = new Function('%FinalizeOptimization();') as () => void;

    const sum = new Float64Array(1);
    // far more than the bytecode that V8 inlines whatever the budget (some tens of bytes), and a double as its result
    const tooBigToInline = (i: number): number => {
        let value = i * 1.5 + 0.25;
        value += i * 0.5;
        value -= i * 0.125;
        value *= 1.0625;
        value += i * 0.75;
        value -= i * 0.375;
        value += i * 2.5;
        value *= 1.125;
        value += i * 3.5;
        value -= i * 0.625;
        return value + 0.5;
    };
    const run = (): void => {
        for (let i = 0; i < CALLS; i++) {
            sum[0] = (sum[0] as number) + tooBigToInline(i);
        }
    };
    const youngBytes = (): number =>
        v8.getHeapSpaceStatistics().find((space) => 'new_space' === space.space_name)!.space_used_size;

    prepare(run);
    run();
    run();
    // A run counts if it ran optimised, before and after (a lower tier boxes whatever the flag says), and no collection
    // happened in it (which would hide what it allocated). The least of them: what a run allocates at all times.
    let allocated = Infinity;
    for (let i = 0, qualifying = 0; i < MAX_RUNS && qualifying < QUALIFYING_RUNS; i++) {
        if (!isOptimized(run)) {
            // V8 ignores the request while a compile of its own is under way, which on a loaded host outlasts all runs
            awaitCompiler();
            prepare(run);
            optimize(run);
            run();
        }
        const profiler = new v8.GCProfiler();
        profiler.start();
        const optimizedBefore = isOptimized(run);
        const before = youngBytes();
        run();
        const bytes = youngBytes() - before;
        const optimized = optimizedBefore && isOptimized(run);
        const collections = profiler.stop().statistics.length; // always stopped: a running one records every collection
        if (optimized && 0 === collections) {
            allocated = Math.min(allocated, bytes);
            qualifying++;
        }
    }
    if (Infinity === allocated) {
        throw new Error(
            `cannot tell whether inlining is off: none of ${MAX_RUNS} runs ran optimised without a collection on ${process.version}`,
        );
    }
    // a heap number per call is 16 bytes; none where the function is inlined
    if (allocated < CALLS * 8) {
        throw new Error(
            `inlining is not off: ${CALLS} calls allocated ${allocated} B, so V8 did not take ${FLAG} on ${process.version}`,
        );
    }
}
