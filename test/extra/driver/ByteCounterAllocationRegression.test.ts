// Regression tests of issue #94: the byte counters of the driver ("Bytes received", "Bytes sent", "Retransmitted
// bytes") were read and written as a `number`, which above 2^31 is a heap number across a call that V8 does not inline:
// 16 to 32 B per data cycle, and in the receiver in every idle cycle too. They are added to as two `int` halves now
// (`AtomicCounter.addIntRelease`, spec D127). Each path is measured from counters that cross 2^31, that start above it,
// and that are near 2^53. The socket is a sink that counts (a `vi.fn` allocates), positions and times stay small.
import type { Socket } from 'node:dgram';
import { describe, expect, it, vi } from 'vitest';
import { UnsafeBuffer } from '../../../src/agrona/concurrent/UnsafeBuffer.js';
import { AtomicCounter } from '../../../src/agrona/concurrent/status/AtomicCounter.js';
import { LogBufferDescriptor } from '../../../src/client/logbuffer/LogBufferDescriptor.js';
import { DataHeaderFlyweight } from '../../../src/client/protocol/DataHeaderFlyweight.js';
import { SystemCounterDescriptor } from '../../../src/driver/status/SystemCounterDescriptor.js';
import type { SystemCounters } from '../../../src/driver/status/SystemCounters.js';
import { expectNoAllocation } from '../../support/Allocation.js';
import { ReceiverRig } from '../../support/ReceiverRig.js';
import { SenderRig } from '../../support/SenderRig.js';

const ITERATIONS = 300_000;
const FRAME = 1024;
const FRAMES = 40;
const MASK = LogBufferDescriptor.TERM_MIN_LENGTH - 1;
const STARTS = [
    ['2^31 - 64', 2 ** 31 - 64],
    ['2^33', 2 ** 33],
    ['2^53 - 2^32', 2 ** 53 - 2 ** 32],
] as const;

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

function counterOf(rig: SenderRig | ReceiverRig, descriptor: SystemCounterDescriptor): AtomicCounter {
    return (rig.context.systemCounters() as SystemCounters).get(descriptor);
}

function newReceiverRig(): ReceiverRig {
    const rig = new ReceiverRig();
    rig.join();
    rig.endpoint.sendDatagramChannel = new SinkSocket() as unknown as Socket;
    rig.cycle(1);

    return rig;
}

/** A sender whose log holds `FRAMES` frames of 1024 bytes, connected. */
function newSenderRig(): { rig: SenderRig; end: number } {
    const rig = new SenderRig();
    rig.sender.doWork();
    rig.sendStatusMessage(0, LogBufferDescriptor.TERM_MIN_LENGTH / 2);
    rig.sender.doWork();
    let end = 0;
    for (let i = 0; i < FRAMES; i++) {
        end = rig.producer.offer(new Uint8Array(992));
    }
    rig.endpoint.sendDatagramChannel = new SinkSocket() as unknown as Socket;
    rig.senderLimit.set(1 << 20);

    return { rig, end };
}

describe('ByteCounterAllocationRegression', () => {
    it.each(STARTS)('idle receiver cycles with "Bytes received" at %s: Regression', async (_name, start) => {
        const rig = newReceiverRig();
        const counter = counterOf(rig, SystemCounterDescriptor.BYTES_RECEIVED);
        const receiver = rig.receiver;
        try {
            counter.set(start);
            await expectNoAllocation((n) => {
                for (let i = 0; i < n; i++) {
                    receiver.doWork();
                }
            }, ITERATIONS);
            expect(counter.get()).toBe(start);

            // and an idle cycle does not write the counter
            const add = vi.spyOn(AtomicCounter.prototype, 'addIntRelease');
            receiver.doWork();
            expect(add).not.toHaveBeenCalled();
            add.mockRestore();
            expect(rig.errors).toEqual([]);
        } finally {
            rig.close();
        }
    });

    it.each(STARTS)(
        'data frames through the receiver with "Bytes received" at %s: Regression',
        async (_name, start) => {
            const rig = newReceiverRig();
            const counter = counterOf(rig, SystemCounterDescriptor.BYTES_RECEIVED);
            const bytes = rig.frame({ termId: rig.initialTermId, termOffset: 0, payload: new Uint8Array(32) });
            const header = new DataHeaderFlyweight(new UnsafeBuffer(bytes));
            const { receiver, endpoint, clock, image, initialTermId } = rig;
            const subscriber = rig.subscriberPosition;
            const rebuild = rig.rebuildPosition;
            let frames = 0;
            let counted = 0;
            try {
                await expectNoAllocation(
                    (n) => {
                        for (let i = 0; i < n; i++) {
                            const position = frames * 64;
                            frames++;
                            header.termOffset(position & MASK);
                            header.termId((initialTermId + (position >>> 16)) | 0);
                            endpoint.onMessage(bytes, ReceiverRig.SOURCE);
                            receiver.doWork();
                            clock.advance(100);
                            if (0 === frames % 64) {
                                image.trackRebuild(clock.nanoTime());
                                subscriber.setRelease(rebuild.get());
                            }
                        }
                        counted += n;
                    },
                    ITERATIONS,
                    0,
                    () => {
                        counter.set(start);
                        counted = 0;
                    },
                );
                expect(counter.get()).toBe(start + counted * 64);
                expect(rig.errors).toEqual([]);
            } finally {
                rig.close();
            }
        },
    );

    it.each(STARTS)('data frames through the sender with "Bytes sent" at %s: Regression', async (_name, start) => {
        const { rig, end } = newSenderRig();
        const counter = counterOf(rig, SystemCounterDescriptor.BYTES_SENT);
        const sender = rig.sender;
        const position = rig.senderPosition;
        let counted = 0;
        try {
            await expectNoAllocation(
                (n) => {
                    for (let i = 0; i < n; i++) {
                        if (position.get() >= end) {
                            position.set(0);
                        }
                        sender.doWork();
                    }
                    counted += n;
                },
                ITERATIONS,
                0,
                () => {
                    counter.set(start);
                    counted = 0;
                },
            );
            expect(counter.get()).toBe(start + counted * FRAME);
            expect(rig.errors).toEqual([]);
        } finally {
            rig.close();
        }
    });

    it.each(STARTS)('retransmits with "Retransmitted bytes" at %s: Regression', async (_name, start) => {
        const { rig } = newSenderRig();
        rig.senderPosition.set(FRAMES * FRAME);
        const counter = counterOf(rig, SystemCounterDescriptor.RETRANSMITTED_BYTES);
        const publication = rig.publication;
        const termId = rig.initialTermId;
        let counted = 0;
        try {
            await expectNoAllocation(
                (n) => {
                    for (let i = 0; i < n; i++) {
                        publication.resend(termId, (i & 15) * FRAME, 2 * FRAME);
                    }
                    counted += n;
                },
                ITERATIONS,
                0,
                () => {
                    counter.set(start);
                    counted = 0;
                },
            );
            expect(counter.get()).toBe(start + counted * 2 * FRAME);
            expect(rig.errors).toEqual([]);
        } finally {
            rig.close();
        }
    });
});
