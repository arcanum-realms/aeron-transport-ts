// Port-only (spec D5): `SystemNanoClock` has no cap. It saturated at 2^53 - 1 ns, about 104 days after the load, and
// time stood still from then on. `performance.now` is stubbed and the module loaded anew, so that its baseline is the
// stubbed value.
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';

const LOAD_MS = 5000;

describe('SystemNanoClockExtraTest', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetModules();
    });

    it('nanoTimeKeepsRunningPast2To53Regression', async () => {
        vi.resetModules();
        const now = vi.spyOn(performance, 'now').mockReturnValue(LOAD_MS);
        const { SystemNanoClock } = await import('../../../../src/agrona/concurrent/SystemNanoClock.js');
        const read = (elapsedMs: number): number => {
            now.mockReturnValue(LOAD_MS + elapsedMs);
            return SystemNanoClock.INSTANCE.nanoTime();
        };

        // 2^53 ns is 9,007,199,254.74... ms
        const below = read(9_007_199_000);
        const at = read(9_007_199_255);
        const next = read(9_007_199_256);
        const tenYears = read(315_360_000_000);
        const later = read(315_360_000_001);

        expect(below).toBe(9_007_199_000 * 1_000_000);
        expect(below).toBeLessThan(Number.MAX_SAFE_INTEGER);
        expect(at).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
        expect(at).toBeGreaterThan(below);
        expect(next).toBeGreaterThan(at);
        expect(tenYears).toBe(315_360_000_000 * 1_000_000);
        expect(later).toBeGreaterThan(tenYears);
    });
});
