// Port-only: the min and tagged flow control against a literal transcription of Java's `AbstractMinMulticastFlowControl`,
// over seeded random calls (status messages, setup triggers and setups, idle cycles, errors). It covers the setup limit
// and its time-out, which `processStatusMessage` and `onIdleState` each have in their own body (spec D141).
import { describe, expect, it } from 'vitest';
import { UnsafeBuffer } from '../../../src/agrona/concurrent/UnsafeBuffer.js';
import { CountersManager } from '../../../src/agrona/concurrent/status/CountersManager.js';
import { ErrorFlyweight } from '../../../src/client/protocol/ErrorFlyweight.js';
import { StatusMessageFlyweight } from '../../../src/client/protocol/StatusMessageFlyweight.js';
import { UdpChannel } from '../../../src/driver/media/UdpChannel.js';
import { MediaDriver } from '../../../src/driver/MediaDriver.js';
import { MinMulticastFlowControl } from '../../../src/driver/MinMulticastFlowControl.js';
import { TaggedMulticastFlowControl } from '../../../src/driver/TaggedMulticastFlowControl.js';
import { mulberry32 } from '../../support/Random.js';

const TIMEOUT_NS = 1000;
const SEEDS = 100;
const CALLS = 400;
const END_OF_STREAM = 0x40;

interface ModelReceiver {
    id: number;
    position: number;
    positionPlusWindow: number;
    timeNs: number;
    eos: boolean;
}

/** Java's class, as it is written there: a method for the setup limit, and arrays for the receivers. */
class JavaModel {
    public receivers: ModelReceiver[] = [];
    public triggered = false;
    /** The calls that answered with the setup limit, and the calls that found it timed out. */
    public limitUsed = 0;
    public limitExpired = 0;
    private lastSetupLimit = -1;
    private timeOfLastSetupNs = 0;

    private readonly groupMinSize: number;

    public constructor(groupMinSize: number) {
        this.groupMinSize = groupMinSize;
    }

    private lastSetupSenderLimit(nowNs: number): number {
        if (-1 !== this.lastSetupLimit) {
            if (this.timeOfLastSetupNs + TIMEOUT_NS - nowNs < 0) {
                this.lastSetupLimit = -1;
                this.limitExpired++;
            } else {
                this.limitUsed++;
                return this.lastSetupLimit;
            }
        }

        return Number.MAX_SAFE_INTEGER;
    }

    public onSetup(senderLimit: number, timeNs: number): number {
        if (this.triggered && this.receivers.length > 0) {
            this.timeOfLastSetupNs = timeNs;
            this.lastSetupLimit = senderLimit;
        }
        this.triggered = false;

        return senderLimit;
    }

    public onIdle(timeNs: number, senderLimit: number): number {
        let min = this.lastSetupSenderLimit(timeNs);
        let removed = 0;
        const receivers = this.receivers;
        for (let last = receivers.length - 1, i = last; i >= 0; i--) {
            const receiver = receivers[i]!;
            if (receiver.timeNs + TIMEOUT_NS - timeNs < 0 || receiver.eos) {
                receivers[i] = receivers[last--]!;
                removed++;
            } else {
                min = Math.min(min, receiver.positionPlusWindow);
            }
        }
        if (removed > 0) {
            this.receivers = receivers.slice(0, receivers.length - removed);
        }

        return this.receivers.length < this.groupMinSize || 0 === this.receivers.length ? senderLimit : min;
    }

    public onStatusMessage(
        id: number,
        position: number,
        window: number,
        eos: boolean,
        senderLimit: number,
        timeNs: number,
        matches: boolean,
    ): number {
        const positionPlusWindow = position + window;
        let isExisting = false;
        let min = this.lastSetupSenderLimit(timeNs);
        for (const receiver of this.receivers) {
            if (matches && id === receiver.id) {
                receiver.eos = eos;
                receiver.position = Math.max(position, receiver.position);
                receiver.positionPlusWindow = positionPlusWindow;
                receiver.timeNs = timeNs;
                isExisting = true;
            }
            min = Math.min(min, receiver.positionPlusWindow);
        }
        if (!isExisting && !eos && matches && (0 === this.receivers.length || positionPlusWindow >= min - window)) {
            this.receivers = [...this.receivers, { id, position, positionPlusWindow, timeNs, eos: false }];
            min = Math.min(min, positionPlusWindow);
            this.lastSetupLimit = -1;
        }
        if (this.receivers.length < this.groupMinSize) {
            return senderLimit;
        }

        return 0 === this.receivers.length ? Math.max(senderLimit, positionPlusWindow) : Math.max(senderLimit, min);
    }
}

describe('MulticastFlowControlModelExtraTest', () => {
    it.each([
        ['min', 0],
        ['min', 2],
        ['tagged', 0],
        ['tagged', 2],
    ] as const)('%s flow control with a group of %i does what the Java class does', (kind, groupMinSize) => {
        let limitUsed = 0;
        let limitExpired = 0;
        const context = new MediaDriver.Context().tempBuffer(new UnsafeBuffer(new ArrayBuffer(8192)));
        const uri = UdpChannel.parse(
            'aeron:udp?endpoint=224.20.30.39:24326|interface=localhost|fc=' +
                kind +
                ('min' === kind ? ',g:/' : ',g:123/') +
                groupMinSize +
                ',t:' +
                TIMEOUT_NS +
                'ns',
        );
        for (let seed = 1; seed <= SEEDS; seed++) {
            const random = mulberry32(seed);
            const int = (bound: number): number => Math.floor(random() * bound);
            const flowControl = 'min' === kind ? new MinMulticastFlowControl() : new TaggedMulticastFlowControl();
            const counters = new CountersManager(
                new UnsafeBuffer(new ArrayBuffer(64 * 1024)),
                new UnsafeBuffer(new ArrayBuffer(16 * 1024)),
            );
            flowControl.initialize(context, counters, uri, 0, 0, 0, 0, 64 * 1024);
            const model = new JavaModel(groupMinSize);
            const statusMessage = new StatusMessageFlyweight(new Uint8Array(1024));
            const error = new ErrorFlyweight(new Uint8Array(1024));
            let timeNs = 1000;
            let limit = 0;
            let position = 0;
            for (let call = 0; call < CALLS; call++) {
                // mostly small steps, now and then one at the time-out: a little under it, at it or a little over
                timeNs += 0 === int(12) ? TIMEOUT_NS + int(3) - 1 : int(300);
                position += int(3) * 1024;
                const operation = int(10);
                const id = 1 + int(5);
                let actual = 0;
                let expected = 0;
                if (operation < 5) {
                    const consumed = Math.max(0, position - int(4) * 1024);
                    const window = 1024 * (1 + int(16));
                    const eos = 0 === int(12);
                    const tag = int(4);
                    statusMessage.consumptionTermId(consumed >>> 16);
                    statusMessage.consumptionTermOffset(consumed & 0xffff);
                    statusMessage.receiverWindowLength(window);
                    statusMessage.receiverIdHigh(id - 3);
                    statusMessage.receiverIdLow(id);
                    statusMessage.flags(eos ? END_OF_STREAM : 0);
                    statusMessage.groupTag(0 === tag ? 124n : 1 === tag ? null : 123n);
                    const matches = 'min' === kind || tag > 1;
                    if (0 === int(4)) {
                        flowControl.onTriggerSendSetup(statusMessage, null as never, timeNs);
                        model.triggered ||= matches;
                    } else {
                        actual = flowControl.onStatusMessage(statusMessage, null as never, limit, 0, 16, timeNs);
                        expected = model.onStatusMessage(id, consumed, window, eos, limit, timeNs, matches);
                        limit = expected;
                    }
                } else if (operation < 8) {
                    actual = flowControl.onIdle(timeNs, limit, position, false);
                    expected = model.onIdle(timeNs, limit);
                    limit = expected;
                } else if (operation < 9) {
                    actual = flowControl.onSetup(null as never, limit, position, 16, timeNs);
                    expected = model.onSetup(limit, timeNs);
                } else {
                    error.receiverIdHigh(id - 3);
                    error.receiverIdLow(id);
                    error.groupTag(123n);
                    flowControl.onError(error, null as never, timeNs);
                    const receiver = model.receivers.find((r) => r.id === id);
                    if (undefined !== receiver) {
                        receiver.eos = true;
                    }
                }
                expect(actual, `seed ${seed} call ${call} operation ${operation}`).toBe(expected);
                expect(flowControl.hasRequiredReceivers(), `seed ${seed} call ${call}`).toBe(
                    model.receivers.length >= groupMinSize,
                );
            }
            flowControl.close();
            limitUsed += model.limitUsed;
            limitExpired += model.limitExpired;
        }

        // the setup limit was in force, and it timed out, or the comparison above says nothing about either
        expect(limitUsed).toBeGreaterThan(0);
        expect(limitExpired).toBeGreaterThan(0);
    });
});
