/*
 * Copyright 2014-2025 Real Logic Limited.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Modified: ported to TypeScript for aeron-transport-ts.
 */
// Port of org/agrona/concurrent/SystemEpochNanoClock.java @ Agrona 2.6.1
import { performance } from 'node:perf_hooks';
import type { EpochNanoClock } from './EpochNanoClock.js';
import { nanosHigh, nanosLow, readMonotonicNanos } from './MonotonicNanos.js';

const TWO_32 = 4294967296;

/**
 * The epoch time at the monotonic time 0: the wall-clock origin of the process ({@code performance.timeOrigin}), read
 * once against the monotonic clock. Of a few readings the closest pair is taken, as the first run cold.
 */
const ORIGIN_NS = ((): bigint => {
    let gap = -1n;
    let origin = 0n;
    for (let i = 0; i < 16; i++) {
        const before = process.hrtime.bigint();
        const sinceOriginMs = performance.now();
        const after = process.hrtime.bigint();
        if (gap < 0n || after - before < gap) {
            gap = after - before;
            origin = BigInt(Math.floor(sinceOriginMs * 1e6)) - before - gap / 2n;
        }
    }
    return origin + BigInt(Math.round(performance.timeOrigin * 1e3)) * 1000n;
})();
const ORIGIN_LOW = Number(BigInt.asUintN(32, ORIGIN_NS));
const ORIGIN_HIGH = Number(BigInt.asIntN(32, ORIGIN_NS >> 32n));

/**
 * Implementation that calls {@code HighResolutionClock.epochNanos()} in Java. Here the time is the wall-clock origin
 * of the process plus the monotonic clock ({@code process.hrtime.bigint()} read as two int halves, which allocates no
 * heap object, spec D17).
 * <p>
 * The nanoseconds since 1 Jan 1970 are about 1.8e18, above 2^53, so the {@code number} returned is a double rounded
 * to a multiple of 256 ns, and it is not a safe integer (spec D17): do not store it with a {@code long} accessor of
 * a buffer (spec D5 throws {@code RangeError}); use {@link nanoTimeHalves}, which is exact and returns nothing.
 * {@code nanoTime()} costs a heap number of 16 bytes per call where V8 does not inline it into its caller.
 * {@code performance.timeOrigin} has microsecond resolution, so the clock is no closer to the wall clock than that.
 * {@code OffsetEpochNanoClock} is not ported.
 */
export class SystemEpochNanoClock implements EpochNanoClock {
    /**
     * As there is no instance state then this object can be used to save on allocation.
     */
    public static readonly INSTANCE: SystemEpochNanoClock = new SystemEpochNanoClock();

    public nanoTime(): number {
        readMonotonicNanos();
        return (nanosHigh() + ORIGIN_HIGH) * TWO_32 + (nanosLow() + ORIGIN_LOW);
    }

    /** Addition (spec D17): the exact nanoTime() as the two int halves of the Java long. */
    public nanoTimeHalves(out: Int32Array): void {
        readMonotonicNanos();
        const low = nanosLow() + ORIGIN_LOW;
        out[0] = low | 0;
        out[1] = (nanosHigh() + ORIGIN_HIGH + (low >= TWO_32 ? 1 : 0)) | 0;
    }
}
