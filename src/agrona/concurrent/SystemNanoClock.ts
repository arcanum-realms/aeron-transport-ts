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
// Port of org/agrona/concurrent/SystemNanoClock.java @ Agrona 2.6.1
import type { NanoClock } from './NanoClock.js';

const TWO_32 = 4294967296;

/**
 * The monotonic time as 64 bits and as its two int halves. `now[0] = process.hrtime.bigint()` is the one form of a
 * nanosecond clock that V8 compiles without a heap object on every supported node: the BigInt is stored as a machine
 * word. The result must be stored at once (kept, passed or returned it is allocated), and in the method that reads the
 * halves: a helper in another module is one more call for V8 to inline (spec D17).
 */
const now = new BigInt64Array(1);
const halves = new Int32Array(now.buffer);
/** The index of the low half in the platform's order. */
const LOW = 1 === new Uint8Array(new Uint16Array([1]).buffer)[0] ? 0 : 1;
const HIGH = 1 - LOW;

/** The monotonic clock when this module was loaded: the origin of the clock (D5). */
now[0] = process.hrtime.bigint();
const BASELINE_LOW = (halves[LOW] as number) >>> 0;
const BASELINE_HIGH = halves[HIGH] as number;

/**
 * A {@link NanoClock} that delegates to the system monotonic clock, as {@code System.nanoTime()} does. The value is
 * the nanoseconds since this module was loaded (spec 5.2, D5), from {@code process.hrtime.bigint()} read as two int
 * halves, which allocates no heap object (spec D17). The origin of {@code System.nanoTime()} is arbitrary, so the value
 * starts near 0. It has no cap: above 2^53 ns (about 104 days after the load) it is no longer a safe integer and loses
 * nanoseconds (64 ns steps after ten years) but never order, so that timeouts keep ending (D5). A {@code putLong} of
 * such a value throws; the transport stores none.
 * <p>
 * {@code nanoTime()} returns a {@code number}, as the interface has it. A value above the small integers is returned
 * without a heap number only where V8 inlines the method into its caller; elsewhere it costs one of 16 bytes per call.
 */
export class SystemNanoClock implements NanoClock {
    /**
     * As there is no instance state then this object can be used to save on allocation.
     */
    public static readonly INSTANCE: SystemNanoClock = new SystemNanoClock();

    public nanoTime(): number {
        now[0] = process.hrtime.bigint();
        return ((halves[HIGH] as number) - BASELINE_HIGH) * TWO_32 + (((halves[LOW] as number) >>> 0) - BASELINE_LOW);
    }
}
