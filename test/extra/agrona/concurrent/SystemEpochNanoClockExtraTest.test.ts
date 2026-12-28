// Port-only (spec D17): the exact sum of `SystemEpochNanoClock`. `process.hrtime.bigint` is stubbed, in a file of its
// own: a stubbed `process.hrtime` is not inlined any more, so an allocation test after it would measure that.
import { describe, expect, it, vi } from 'vitest';
import { SystemEpochNanoClock } from '../../../../src/agrona/concurrent/SystemEpochNanoClock.js';
import { mulberry32 } from '../../../support/Random.js';

describe('SystemEpochNanoClockExtraTest', () => {
    // the monotonic clock is stubbed, so that the sum with the epoch origin is checked over its whole range: a low half
    // that carries, a time past 2^53 and random times
    it('nanoTimeHalvesAddsTheEpochOriginExactlyAgainstABigIntModel', () => {
        const clock = SystemEpochNanoClock.INSTANCE;
        const out = new Int32Array(2);
        const hrtime = vi.spyOn(process.hrtime, 'bigint');
        const read = (monotonicNs: bigint): bigint => {
            hrtime.mockReturnValue(monotonicNs);
            clock.nanoTimeHalves(out);
            return (BigInt(out[1]!) << 32n) | BigInt(out[0]! >>> 0);
        };
        try {
            const origin = read(0n);
            const check = (monotonicNs: bigint): void => {
                expect(read(monotonicNs)).toBe(BigInt.asIntN(64, origin + monotonicNs));
                // the number is the same time, rounded once to a double
                expect(clock.nanoTime()).toBe(Number(origin + monotonicNs));
            };

            const random = mulberry32(0xc10c);
            for (let i = 0; i < 10_000; i++) {
                check((BigInt(Math.floor(random() * 2 ** 30)) << 32n) | BigInt(Math.floor(random() * 2 ** 32)));
            }
            for (const monotonicNs of [0n, 0xffffffffn, 0x100000000n, (1n << 53n) + 1n, (1n << 62n) - 1n]) {
                check(monotonicNs);
            }
        } finally {
            hrtime.mockRestore();
        }
    });
});
