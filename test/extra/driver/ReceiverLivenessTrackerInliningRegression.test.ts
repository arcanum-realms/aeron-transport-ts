// Regression (port-only, spec 5.3, D127, D141): the liveness check of a publication, which the sender runs in every idle
// cycle, allocates nothing whatever V8 inlines, at times above 2^31. `removeUpTo` took each time from the iterator as a
// returned double, a heap number of 16 bytes where the call was not inlined. A budget of 0 makes every process that case;
// the flag is for the whole process, so this test has a file of its own.
import { describe, expect, it } from 'vitest';
import { ReceiverLivenessTracker } from '../../../src/driver/ReceiverLivenessTracker.js';
import { expectNoAllocation } from '../../support/Allocation.js';
import { turnInliningOff } from '../../support/inliningOff.js';

turnInliningOff();

const LARGE_TIME_NS = 2 ** 45;

describe('ReceiverLivenessTrackerInliningRegression', () => {
    it('removeUpToAllocatesNothingWhenV8InlinesNothing', async () => {
        const tracker = new ReceiverLivenessTracker();
        for (let i = 1; i <= 4; i++) {
            tracker.onStatusMessage(0, i, LARGE_TIME_NS + i);
        }
        const threshold = Float64Array.of(LARGE_TIME_NS - 1);

        await expectNoAllocation((n) => {
            for (let i = 0; i < n; i++) {
                tracker.removeUpTo(threshold);
            }
        }, 500_000);

        expect(tracker.hasReceivers()).toBe(true);
        // the comparison is Java's `<=`: a time at the threshold is removed, one above it stays
        threshold[0] = LARGE_TIME_NS + 3;
        tracker.removeUpTo(threshold);
        expect(tracker.hasReceivers()).toBe(true);
        threshold[0] = LARGE_TIME_NS + 4;
        tracker.removeUpTo(threshold);
        expect(tracker.hasReceivers()).toBe(false);
    });
});
