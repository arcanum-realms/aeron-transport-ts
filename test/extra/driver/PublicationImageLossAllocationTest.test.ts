// Extra tests of T16 (port-only, spec 5.3): the NAK of a gap that stays open and the gap fill of an unreliable image
// allocate nothing in the port's code.
import type { Socket } from 'node:dgram';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { UnsafeBuffer } from '../../../src/agrona/concurrent/UnsafeBuffer.js';
import { LogBufferDescriptor } from '../../../src/client/logbuffer/LogBufferDescriptor.js';
import { DataHeaderFlyweight } from '../../../src/client/protocol/DataHeaderFlyweight.js';
import { SystemCounterDescriptor } from '../../../src/driver/status/SystemCounterDescriptor.js';
import { expectNoAllocation } from '../../support/Allocation.js';
import { ReceiverRig } from '../../support/ReceiverRig.js';

const ITERATIONS = 300_000;
/** Iterations of a long run. */
const LONG_RUN = 2_000_000;
/**
 * The time of one step of the long run, which makes two. The helper runs at most 8.1 million iterations between two restarts
 * (its warm ups included), so the clock stays below 2^31, which V8 keeps in a small integer, and so do the positions (128 bytes each).
 */
const LONG_RUN_STEP_NS = 100;
const MASK = LogBufferDescriptor.TERM_MIN_LENGTH - 1;

// after the import of the helper, which exposes it
const gc = vm.runInNewContext('gc') as () => void;

class SinkSocket {
    public sends = 0;

    public getSendQueueCount(): number {
        return 0;
    }

    public send(): void {
        this.sends++;
    }

    public close(): void {}
}

let rig: ReceiverRig;
let sink: SinkSocket;

/** A joined image whose status messages go to the sink, and the first one is out. */
function newRig(options: ConstructorParameters<typeof ReceiverRig>[0] = {}): void {
    rig = new ReceiverRig(options);
    rig.join();
    sink = new SinkSocket();
    rig.endpoint.sendDatagramChannel = sink as unknown as Socket;
    rig.cycle(1);
}

/** A data header over `bytes` (a frame of `bytes.length`), to be moved along the log: no allocation to set a position. */
function frameHeader(length: number): { bytes: Uint8Array; header: DataHeaderFlyweight } {
    const bytes = rig.frame({ termId: rig.initialTermId, termOffset: 0, payload: new Uint8Array(length - 32) });
    return { bytes, header: new DataHeaderFlyweight(new UnsafeBuffer(bytes)) };
}

afterEach(() => {
    expect(rig.errors).toEqual([]);
    rig.close();
});

describe('PublicationImageLossAllocationTest', () => {
    it('the NAK of a gap that stays open, repeated at the retry delay', async () => {
        newRig({ lossRetryDelayNs: 100 });
        const image = rig.image;
        const receiver = rig.receiver;
        const clock = rig.clock;
        rig.deliver(rig.frame({ termId: rig.initialTermId, termOffset: 0, payload: new Uint8Array(32) }));
        rig.deliver(rig.frame({ termId: rig.initialTermId, termOffset: 128, payload: new Uint8Array(32) })); // frame 1 is lost
        let naks = 0;

        await expectNoAllocation((n) => {
            for (let i = 0; i < n; i++) {
                clock.advance(100);
                image.trackRebuild(clock.nanoTime()); // the gap is reported again: its retry delay is over
                receiver.doWork(); // and the NAK is sent
            }
            naks += n;
        }, ITERATIONS);

        expect(rig.counter(SystemCounterDescriptor.NAK_MESSAGES_SENT)).toBeGreaterThanOrEqual(naks);
        expect(rig.rebuildPosition.get()).toBe(64);
        expect(sink.sends).toBeGreaterThanOrEqual(naks);
    });

    it('the gap fill of an unreliable image', async () => {
        newRig({ isReliable: false });
        const { bytes, header } = frameHeader(64);
        const image = rig.image;
        const receiver = rig.receiver;
        const clock = rig.clock;
        const endpoint = rig.endpoint;
        const subscriber = rig.subscriberPosition;
        const rebuild = rig.rebuildPosition;
        const initialTermId = rig.initialTermId;
        let pairs = 0;

        await expectNoAllocation((n) => {
            for (let i = 0; i < n; i++) {
                const position = (2 * pairs + 1) * 64; // the frame before it is lost
                header.termOffset(position & MASK);
                header.termId((initialTermId + (position >>> 16)) | 0);
                endpoint.onMessage(bytes, ReceiverRig.SOURCE);
                receiver.doWork();
                clock.advance(100);
                image.trackRebuild(clock.nanoTime()); // the gap is found
                receiver.doWork(); // and filled with a padding frame
                clock.advance(100);
                image.trackRebuild(clock.nanoTime());
                subscriber.setRelease(rebuild.get());
                pairs++;
            }
        }, ITERATIONS / 2);

        expect(rig.counter(SystemCounterDescriptor.LOSS_GAP_FILLS)).toBe(pairs);
        expect(rig.counter(SystemCounterDescriptor.NAK_MESSAGES_SENT)).toBe(0);
        expect(rig.rebuildPosition.get()).toBe(pairs * 128);
    });
    // Issue #43: the NAK and the insert of the retransmit in one loop, last in the file, so that it runs in whatever state
    // of the optimizing compiler the tests before it have left, and for 2 million iterations (7 times the others). The
    // frame after the lost one arrives, the gap is found and NAKed, and the retransmit fills it. Every measurement has a new
    // rig: above 2^31 each time or position that crosses a call is a heap number (spec D127), and the clock of a second
    // attempt that went on from the first passed that (issue #92).
    async function expectNoAllocationForLossAndRetransmit(stepNs: number, attemptsToSpoil: number): Promise<void> {
        newRig({ lossRetryDelayNs: stepNs });
        let { bytes, header } = frameHeader(64);
        let pairs = 0;
        const restart = (): void => {
            expect(rig.errors).toEqual([]);
            rig.close();
            newRig({ lossRetryDelayNs: stepNs });
            ({ bytes, header } = frameHeader(64));
            pairs = 0;
        };
        let toSpoil = attemptsToSpoil;
        // A collection that is not the loop's own: the attempt does not count. The warm ups before it collect too, so that
        // the measured run is not deoptimised by a branch that it had not seen.
        const endOfRun = (n: number): void => {
            if (toSpoil > 0) {
                gc();
                toSpoil -= LONG_RUN === n ? 1 : 0;
            }
        };

        await expectNoAllocation(
            (n) => {
                const { image, receiver, clock, endpoint, initialTermId } = rig;
                const subscriber = rig.subscriberPosition;
                const rebuild = rig.rebuildPosition;
                for (let i = 0; i < n; i++) {
                    const position = 128 * pairs;
                    header.termOffset((position + 64) & MASK); // the frame after the lost one
                    header.termId((initialTermId + ((position + 64) >>> 16)) | 0);
                    endpoint.onMessage(bytes, ReceiverRig.SOURCE);
                    receiver.doWork();
                    clock.advance(stepNs);
                    image.trackRebuild(clock.nanoTime()); // the gap is found
                    receiver.doWork(); // and NAKed
                    header.termOffset(position & MASK); // the retransmit
                    header.termId((initialTermId + (position >>> 16)) | 0);
                    endpoint.onMessage(bytes, ReceiverRig.SOURCE);
                    receiver.doWork();
                    clock.advance(stepNs);
                    image.trackRebuild(clock.nanoTime());
                    subscriber.setRelease(rebuild.get());
                    pairs++;
                }
                endOfRun(n);
            },
            LONG_RUN,
            0,
            restart,
        );

        expect(toSpoil).toBe(0);
        expect(rig.counter(SystemCounterDescriptor.NAK_MESSAGES_SENT)).toBeGreaterThanOrEqual(pairs);
        expect(rig.rebuildPosition.get()).toBe(pairs * 128);
        expect(pairs * 128).toBeGreaterThan(8 * LogBufferDescriptor.TERM_MIN_LENGTH);
        expect(rig.clock.nanoTime()).toBeLessThan(2 ** 31);
    }

    it('aSpoiledAttemptDoesNotMoveTheLossLoopPastTheSmallIntegersRegression', async () => {
        // three measurements at 400 ns per iteration pass 2^31, and one has room for more than twice its iterations
        await expectNoAllocationForLossAndRetransmit(200, 2);
    });

    it('Adversarial: the NAK of a gap and the insert of its retransmit, over many terms, run last in the file', async () => {
        await expectNoAllocationForLossAndRetransmit(LONG_RUN_STEP_NS, 0);
    });
});
