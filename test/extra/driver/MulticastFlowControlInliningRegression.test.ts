// Regression (port-only, spec 5.3, D141): a status message from a known receiver allocates nothing, whatever V8 inlines.
// `processStatusMessage` took its first minimum from a method that returned a double. When V8's inlining budget was used up
// before that call, which differs from process to process, each status message made a heap number of 16 bytes. A budget of 0
// makes every process that case. The flag is for the whole process, so these tests have a file of their own.
import v8 from 'node:v8';
import { describe, expect, it } from 'vitest';
import { UnsafeBuffer } from '../../../src/agrona/concurrent/UnsafeBuffer.js';
import { CountersManager } from '../../../src/agrona/concurrent/status/CountersManager.js';
import { CountersReader } from '../../../src/agrona/concurrent/status/CountersReader.js';
import { StatusMessageFlyweight } from '../../../src/client/protocol/StatusMessageFlyweight.js';
import { UdpChannel } from '../../../src/driver/media/UdpChannel.js';
import { MediaDriver } from '../../../src/driver/MediaDriver.js';
import { MinMulticastFlowControl } from '../../../src/driver/MinMulticastFlowControl.js';
import { TaggedMulticastFlowControl } from '../../../src/driver/TaggedMulticastFlowControl.js';
import { expectNoAllocation } from '../../support/Allocation.js';

v8.setFlagsFromString('--max-inlined-bytecode-size-cumulative=0');

const COUNTERS_LENGTH = 16 * 1024;
const RECEIVERS = 8;
const WINDOW_LENGTH = 16 * 1024;
const TERM_OFFSET = 4096;
const URI = 'aeron:udp?endpoint=224.20.30.39:24326|interface=localhost|fc=';

describe('MulticastFlowControlInliningRegression', () => {
    it.each([
        { name: 'min', newFlowControl: () => new MinMulticastFlowControl(), params: 'min', tag: null },
        { name: 'tagged', newFlowControl: () => new TaggedMulticastFlowControl(), params: 'tagged,g:123/1', tag: 123n },
    ])('$name: onStatusMessage allocates nothing when V8 inlines nothing', async ({ newFlowControl, params, tag }) => {
        const flowControl = newFlowControl();
        const metadataLength = COUNTERS_LENGTH * (CountersReader.METADATA_LENGTH / CountersReader.COUNTER_LENGTH);
        const countersManager = new CountersManager(
            new UnsafeBuffer(new ArrayBuffer(metadataLength)),
            new UnsafeBuffer(new ArrayBuffer(COUNTERS_LENGTH)),
        );
        const context = new MediaDriver.Context().tempBuffer(new UnsafeBuffer(new ArrayBuffer(8192)));
        flowControl.initialize(context, countersManager, UdpChannel.parse(URI + params), 0, 0, 0, 0, 0);
        const flyweight = new StatusMessageFlyweight(new Uint8Array(1024));
        flyweight.consumptionTermId(0);
        flyweight.consumptionTermOffset(TERM_OFFSET);
        flyweight.receiverWindowLength(WINDOW_LENGTH);
        flyweight.groupTag(tag);
        for (let i = 1; i <= RECEIVERS; i++) {
            flyweight.receiverIdLow(i);
            flowControl.onStatusMessage(flyweight, null as never, 0, 0, 0, 0);
        }
        let limit = 0;

        await expectNoAllocation((n) => {
            for (let i = 0; i < n; i++) {
                flyweight.receiverIdLow((i & 7) + 1);
                limit = flowControl.onStatusMessage(flyweight, null as never, limit & 0xffff, 0, 0, 0);
            }
        }, 1_000_000);

        expect(limit).toBe(TERM_OFFSET + WINDOW_LENGTH);
    });
});
