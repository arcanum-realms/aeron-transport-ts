// Port-only (spec D142): unicast over IPv6 with channels that name no interface, through one driver.
import { afterEach, describe, expect, it } from 'vitest';
import { UnsafeBuffer } from '../../src/agrona/concurrent/UnsafeBuffer.js';
import type { ConcurrentPublication } from '../../src/client/ConcurrentPublication.js';
import { EmbeddedRig } from '../support/EmbeddedRig.js';
import { freeUdpPort, hasIpv6Loopback, skipUnlessRequired } from '../support/Udp.js';

describe('unicast over IPv6', () => {
    let rig: EmbeddedRig | null = null;

    afterEach(() => {
        rig?.close();
        rig = null;
    });

    it('messagesArriveInOrderOverTheIpv6LoopbackRegression', async (ctx) => {
        if (!hasIpv6Loopback()) {
            skipUnlessRequired(ctx, 'no IPv6 loopback on this host');
        }

        const r = (rig = new EmbeddedRig());
        const channel = 'aeron:udp?endpoint=[::1]:' + freeUdpPort();
        const subscription = r.aeron.addSubscription(channel, 1001);
        const publication = r.aeron.addPublication(channel, 1001) as ConcurrentPublication;
        // connected only once a status message came back
        await r.until(() => publication.isConnected() && subscription.isConnected(), 'connection');

        const received: number[] = [];
        const message = new UnsafeBuffer(new Uint8Array(1000));
        let sent = 0;
        await r.until(() => {
            message.putInt(0, sent);
            if (sent < 500 && publication.offer(message, 0, 1000) > 0) {
                sent++;
            }
            subscription.poll({ onFragment: (buffer, offset) => void received.push(buffer.getInt(offset)) }, 10);
            return 500 === received.length;
        }, '500 messages');

        expect(received).toEqual(Array.from({ length: 500 }, (_, i) => i));
        expect(r.errors).toEqual([]);
    });
});
