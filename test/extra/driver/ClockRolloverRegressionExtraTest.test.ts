// Port-only (spec D5): the times of the driver on an injected clock that starts just below 2^53 ns and crosses it. An
// injected clock never saturated: a test that says "guard" covers code that was already right, the others fail on
// the old code for the reason they give.
import { describe, expect, it, vi } from 'vitest';
import { UnsafeBuffer } from '../../../src/agrona/concurrent/UnsafeBuffer.js';
import type { AtomicCounter } from '../../../src/agrona/concurrent/status/AtomicCounter.js';
import { HeaderFlyweight } from '../../../src/client/protocol/HeaderFlyweight.js';
import { RttMeasurementFlyweight } from '../../../src/client/protocol/RttMeasurementFlyweight.js';
import type { CongestionControl } from '../../../src/driver/CongestionControl.js';
import type { FlowControl } from '../../../src/driver/FlowControl.js';
import { LossDetector } from '../../../src/driver/LossDetector.js';
import type { LossHandler } from '../../../src/driver/LossHandler.js';
import { ReceiverLivenessTracker } from '../../../src/driver/ReceiverLivenessTracker.js';
import { RetransmitHandler } from '../../../src/driver/RetransmitHandler.js';
import type { RetransmitSender } from '../../../src/driver/RetransmitSender.js';
import { StaticDelayGenerator } from '../../../src/driver/StaticDelayGenerator.js';
import { SystemCounterDescriptor } from '../../../src/driver/status/SystemCounterDescriptor.js';
import type { SystemCounters } from '../../../src/driver/status/SystemCounters.js';
import { EmbeddedRig, ManualClock } from '../../support/EmbeddedRig.js';
import { ReceiverRig } from '../../support/ReceiverRig.js';
import { SenderRig } from '../../support/SenderRig.js';
import { freeUdpPort } from '../../support/Udp.js';

const LIMIT_NS = 2 ** 53;
const MS = 1_000_000;

describe('ClockRolloverRegression driver', () => {
    // old code: `RangeError` from the `Long.checkSafe` of the `put` of the time into the map
    it('receiverLivenessGoesOnPast2To53Regression', () => {
        const tracker = new ReceiverLivenessTracker();
        const nowNs = LIMIT_NS + 1000 * MS;

        tracker.onStatusMessage(0, 1, nowNs);
        tracker.onIdle(nowNs + 5000 * MS - 1000, 5000 * MS);
        expect(tracker.hasReceivers()).toBe(true);
        tracker.onIdle(nowNs + 5000 * MS, 5000 * MS);
        expect(tracker.hasReceivers()).toBe(false);
    });

    // old code: `RangeError` from `Long.checkSafe` on the second status message
    it('networkPublicationConnectionTimesOutPast2To53Regression', () => {
        const rig = new SenderRig();
        try {
            const timeoutNs = rig.context.publicationConnectionTimeoutNs();
            const publication = rig.publication as unknown as { hasReceivers: boolean };

            rig.clock.update(LIMIT_NS - 1000 * MS);
            rig.sendStatusMessage(0, rig.termLength / 2);
            expect(publication.hasReceivers).toBe(true);

            const secondNs = LIMIT_NS + 1000 * MS;
            rig.clock.update(secondNs);
            rig.sendStatusMessage(0, rig.termLength / 2);
            rig.publication.updateHasReceivers(secondNs + timeoutNs - 1000);
            expect(publication.hasReceivers).toBe(true);
            rig.publication.updateHasReceivers(secondNs + timeoutNs);
            expect(publication.hasReceivers).toBe(false);
            expect(rig.errors).toEqual([]);
        } finally {
            rig.close();
        }
    });

    // guard
    it('publicationImageConnectionTimesOutPast2To53Regression', () => {
        const timeoutNs = 10_000 * MS;
        const rig = new ReceiverRig({ imageLivenessTimeoutNs: timeoutNs });
        try {
            const startNs = LIMIT_NS - 5000 * MS;
            rig.clock.update(startNs);
            const image = rig.join();

            expect(image.isConnected(startNs + timeoutNs - 1000)).toBe(true);
            expect(image.isConnected(startNs + timeoutNs + 1000)).toBe(false);
            expect(rig.errors).toEqual([]);
        } finally {
            rig.close();
        }
    });

    // fails on the old code with a status message deadline of `now - 1`, which is `now` above 2^54
    it('aResponseSetupIsSentInTheCycleOfADeadlineResetPast2To54Regression', () => {
        const rig = new ReceiverRig();
        try {
            rig.clock.update(2 ** 54 + 1000 * MS);
            rig.receiver.onStart(); // the duty cycle is measured from now, not from 0
            const image = rig.join();
            rig.cycle();
            const sendResponseSetup = vi.spyOn(rig.endpoint, 'sendResponseSetup');

            image.responseSessionId(99);
            image.requestNextSmDeadlineReset();
            const scheduler = image as unknown as {
                scheduleStatusMessage: (smPosition: number, receiverWindowLength: number) => void;
            };
            scheduler.scheduleStatusMessage(image.joinPosition(), rig.windowLength);
            rig.cycle();

            expect(sendResponseSetup).toHaveBeenCalledWith(expect.anything(), rig.sessionId, rig.streamId, 99);
            expect(rig.errors).toEqual([]);
        } finally {
            rig.close();
        }
    });

    // guard
    it('rttOfARequestSentBeforeAndAnsweredAfter2To53Regression', () => {
        const rig = new ReceiverRig();
        try {
            const image = rig.join();
            const congestionControl = (image as unknown as { congestionControl: CongestionControl }).congestionControl;
            const onRtt = vi.spyOn(congestionControl, 'onRttMeasurement');
            vi.spyOn(congestionControl, 'shouldMeasureRtt').mockReturnValue(true);
            image.addDestinationConnectionIfUnknown(0, rig.sourceAddress);

            rig.clock.update(LIMIT_NS - 1000);
            image.initiateAnyRttMeasurements(rig.clock.nanoTime());
            const requests = rig.sent(HeaderFlyweight.HDR_TYPE_RTTM);
            expect(requests).toHaveLength(1);
            const request = new RttMeasurementFlyweight(new UnsafeBuffer(requests[0] as Uint8Array));
            const reply = new RttMeasurementFlyweight(new UnsafeBuffer(new Uint8Array(64)));
            reply.echoTimestampNs(request.echoTimestampNs()).receptionDelta(0n);

            rig.clock.update(LIMIT_NS + 1000);
            image.onRttMeasurement(reply, 0, rig.sourceAddress);

            expect(onRtt).toHaveBeenCalledWith(LIMIT_NS + 1000, 2000, rig.sourceAddress);
        } finally {
            rig.close();
        }
    });

    // guard
    it('retransmitDelayAndLingerEndPast2To53Regression', () => {
        let nowNs = LIMIT_NS - 10 * MS;
        const resend = vi.fn<RetransmitSender['resend']>();
        const sender = { resend };
        const flowControl = {
            maxRetransmissionLength: (_termOffset: number, length: number) => length,
        } as unknown as FlowControl;
        const handler = new RetransmitHandler(
            { nanoTime: () => nowNs },
            new StaticDelayGenerator(20 * MS),
            new StaticDelayGenerator(40 * MS),
            true,
            16,
            { increment: () => 0 } as unknown as AtomicCounter,
        );
        const nak = (): void => handler.onNak(1, 0, 64, 64 * 1024, 1408, flowControl, sender);
        const at = (timeNs: number): void => {
            nowNs = timeNs;
            handler.processTimeouts(nowNs, sender);
        };

        nak();
        const delayEndNs = nowNs + 20 * MS;
        at(delayEndNs - 1000);
        expect(resend).not.toHaveBeenCalled();
        at(delayEndNs + 1000);
        expect(resend).toHaveBeenCalledTimes(1);

        // a NAK while the action lingers is ignored: the delay of a resend for it passes, still within the linger
        const lingerEndNs = nowNs + 40 * MS;
        at(nowNs + 1000);
        nak();
        at(nowNs + 20 * MS + 1000);
        expect(resend).toHaveBeenCalledTimes(1);
        // after the linger it is accepted again
        at(lingerEndNs + 1000);
        expect(resend).toHaveBeenCalledTimes(1);
        nak();
        at(nowNs + 20 * MS + 1000);
        expect(resend).toHaveBeenCalledTimes(2);
    });

    // guard
    it('nakDelayEndsPast2To53Regression', () => {
        const onGapDetected = vi.fn<LossHandler['onGapDetected']>();
        const detector = new LossDetector(new StaticDelayGenerator(20 * MS), { onGapDetected });
        const termBuffer = new UnsafeBuffer(new ArrayBuffer(64 * 1024));
        const scan = (nowNs: number): number => detector.scan(termBuffer, 0, 96, nowNs, 64 * 1024 - 1, 16, 0);
        const startNs = LIMIT_NS - 10 * MS;

        scan(startNs);
        scan(startNs + 20 * MS - 1000);
        expect(onGapDetected).not.toHaveBeenCalled();
        scan(startNs + 20 * MS + 1000);
        expect(onGapDetected).toHaveBeenCalledTimes(1);
        scan(startNs + 40 * MS + 2000);
        expect(onGapDetected).toHaveBeenCalledTimes(2);
    });

    // guard: client liveness is judged on the epoch clock, but by timers of the conductor that run on the nano clock
    it('aSilentClientTimesOutInTheDriverPast2To53Regression', () => {
        const clock = new ManualClock();
        clock.ns = LIMIT_NS - 5000 * MS;
        const rig = new EmbeddedRig(
            false,
            (ctx) => void ctx.epochClock(clock).nanoClock(clock),
            (ctx) => void ctx.epochClock(clock).nanoClock(clock),
        );
        try {
            rig.aeron.asyncAddPublication('aeron:udp?endpoint=localhost:' + freeUdpPort(), 1001);
            for (let i = 0; i < 20; i++) {
                clock.ns += MS;
                rig.cycle();
            }
            const systemCounters = rig.driver.context().systemCounters() as SystemCounters;
            const timeouts = systemCounters.get(SystemCounterDescriptor.CLIENT_TIMEOUTS);
            const driverAlone = (millis: number): void => {
                for (let i = 0; i < millis; i++) {
                    clock.ns += MS;
                    rig.driver.sharedAgentInvoker().invoke();
                }
            };

            driverAlone(9000);
            expect(clock.ns).toBeGreaterThan(LIMIT_NS);
            expect(timeouts.get()).toBe(0);
            driverAlone(3000);
            expect(timeouts.get()).toBe(1);
        } finally {
            rig.close();
        }
    });
});
