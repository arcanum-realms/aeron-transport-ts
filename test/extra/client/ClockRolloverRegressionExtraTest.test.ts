// Port-only (spec D5): the client conductor and the linger of log buffers on an injected clock that starts just below
// 2^53 ns and crosses it. An injected clock never saturated, so the conductor tests are guards for code that was
// already right; the linger test of a log that does not linger fails where "never" is `Long.MAX_VALUE` (2^53 - 1).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { CopyBroadcastReceiver } from '../../../src/agrona/concurrent/broadcast/CopyBroadcastReceiver.js';
import { NoOpIdleStrategy } from '../../../src/agrona/concurrent/NoOpIdleStrategy.js';
import type { Lock } from '../../../src/agrona/concurrent/NoOpLock.js';
import { AtomicCounter } from '../../../src/agrona/concurrent/status/AtomicCounter.js';
import { CountersManager } from '../../../src/agrona/concurrent/status/CountersManager.js';
import { UnsafeBuffer } from '../../../src/agrona/concurrent/UnsafeBuffer.js';
import { NEVER_NS } from '../../../src/agrona/jdk.js';
import { StandardCharsets } from '../../../src/agrona/jdkLang.js';
import { Aeron } from '../../../src/client/Aeron.js';
import { ClientConductor } from '../../../src/client/ClientConductor.js';
import { DriverProxy } from '../../../src/client/DriverProxy.js';
import { DriverTimeoutException } from '../../../src/client/exceptions/DriverTimeoutException.js';
import { LogBufferDescriptor } from '../../../src/client/logbuffer/LogBufferDescriptor.js';
import { LogBuffers } from '../../../src/client/LogBuffers.js';
import { HeartbeatTimestamp } from '../../../src/client/status/HeartbeatTimestamp.js';
import { MemoryLogFactory } from '../../../src/driver/buffer/MemoryLogFactory.js';
import { assertThrows } from '../../support/Assertions.js';
import { mock } from '../../support/Mockito.js';

const { PAGE_MIN_SIZE, TERM_MIN_LENGTH } = LogBufferDescriptor;

const LIMIT_NS = 2 ** 53;
const MS = 1_000_000;
const CHANNEL = 'aeron:udp?endpoint=localhost:40124';
const STREAM_ID = 1002;

function newLogBuffers(): LogBuffers {
    const factory = new MemoryLogFactory(4096, null, new AtomicCounter(new UnsafeBuffer(new ArrayBuffer(1024)), 0));
    const rawLog = factory.newPublication(42, TERM_MIN_LENGTH, false);
    LogBufferDescriptor.termLength(rawLog.metaData(), TERM_MIN_LENGTH);
    LogBufferDescriptor.pageSize(rawLog.metaData(), PAGE_MIN_SIZE);
    return new LogBuffers(rawLog.fileName(), factory);
}

describe('ClockRolloverRegression client', () => {
    let timeNs: number;
    let stepPerReadNs: number;
    let driverProxy: DriverProxy;
    let context: Aeron.Context;

    beforeEach(() => {
        timeNs = LIMIT_NS - 1000 * MS;
        stepPerReadNs = 0;
        driverProxy = mock(DriverProxy).mock;
        (driverProxy.timeOfLastDriverKeepaliveMs as Mock<() => number>).mockImplementation(() => 1000);
        (driverProxy.addPublication as Mock<() => number>).mockImplementation(() => 2000);

        const countersMemory = new ArrayBuffer(640 * 1024);
        context = new Aeron.Context()
            .clientLock({
                lock: vi.fn(),
                lockInterruptibly: vi.fn(),
                tryLock: vi.fn(() => true),
                unlock: vi.fn(),
                newCondition: vi.fn(),
            } as unknown as Lock)
            .epochClock({ time: () => 1000 })
            .nanoClock({ nanoTime: () => (timeNs += stepPerReadNs) })
            .awaitingIdleStrategy(new NoOpIdleStrategy())
            .toClientBuffer(mock(CopyBroadcastReceiver).mock)
            .driverProxy(driverProxy)
            .logBuffersFactory({ map: vi.fn() })
            .errorHandler({ onError: vi.fn() })
            .keepAliveIntervalNs(500 * MS)
            .driverTimeoutMs(100)
            .interServiceTimeoutNs(1000 * MS);
        context.countersMetaDataBuffer(new UnsafeBuffer(countersMemory, 0, 512 * 1024));
        context.countersValuesBuffer(new UnsafeBuffer(countersMemory, 512 * 1024, 128 * 1024));
    });

    function newConductor(): ClientConductor {
        return new ClientConductor(context, mock(Aeron).mock);
    }

    it('keepaliveGoesOnPast2To53Regression', () => {
        let timeMs = 1000;
        context.epochClock({ time: () => timeMs });
        (driverProxy.timeOfLastDriverKeepaliveMs as Mock<() => number>).mockImplementation(() => timeMs);
        const heartbeat = HeartbeatTimestamp.allocate(
            new UnsafeBuffer(new ArrayBuffer(1024)),
            'client-heartbeat',
            HeartbeatTimestamp.HEARTBEAT_TYPE_ID,
            new CountersManager(
                context.countersMetaDataBuffer() as UnsafeBuffer,
                context.countersValuesBuffer() as UnsafeBuffer,
                StandardCharsets.US_ASCII,
            ),
            context.clientId(),
        );
        const conductor = newConductor();
        const advance = (millis: number): void => {
            timeNs += millis * MS;
            timeMs += millis;
            conductor.doWork();
        };

        for (let i = 0; i < 4; i++) {
            advance(600);
            expect(heartbeat.get()).toBe(timeMs);
            const sentMs = timeMs;
            // within the interval of 500 ms of the keepalive just sent: none
            advance(100);
            expect(heartbeat.get()).toBe(sentMs);
        }

        expect(timeNs).toBeGreaterThan(LIMIT_NS);
        expect(conductor.isTerminating()).toBe(false);
    });

    it('theWaitForTheDriverEndsPast2To53Regression', () => {
        timeNs = LIMIT_NS - 50 * MS;
        const conductor = newConductor();
        stepPerReadNs = 10 * MS;

        assertThrows(DriverTimeoutException, () => conductor.addPublication(CHANNEL, STREAM_ID));

        expect(timeNs).toBeGreaterThan(LIMIT_NS);
    });

    // defensive: `checkLingeringResources` sees only logs that already have a deadline
    it('aLogThatDoesNotLingerIsNotDuePast2To53Regression', () => {
        const logBuffers = newLogBuffers();

        expect(logBuffers.lingerDeadlineNs()).toBe(NEVER_NS);
        expect(logBuffers.lingerDeadlineNs() - (LIMIT_NS + 1000 * MS) < 0).toBe(false);
    });

    it('aLingeringLogIsFreedWhenItsDeadlineIsPast2To53Regression', () => {
        const conductor = newConductor();
        const logBuffers = newLogBuffers();
        const close = vi.spyOn(logBuffers, 'close');
        logBuffers.incRef();
        conductor.releaseLogBuffers(logBuffers, 7, 1500 * MS);
        expect(logBuffers.lingerDeadlineNs()).toBeGreaterThan(LIMIT_NS);

        for (let i = 0; i < 2; i++) {
            timeNs += 600 * MS;
            conductor.doWork();
        }
        expect(close).not.toHaveBeenCalled();

        timeNs += 600 * MS;
        conductor.doWork();
        expect(close).toHaveBeenCalledTimes(1);
    });
});
