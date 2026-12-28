// Extra tests of T18 (port-only, spec D42, D55): a full command queue of the sender or the receiver must never leave a
// publication or a subscription registered that the agent was not told of. `CommandProxy.offer` throws on a full queue
// (Java spins), so the conductor checks the room first and waits (a command) or defers (a removal, D55).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CachedEpochClock } from '../../../src/agrona/concurrent/CachedEpochClock.js';
import { CachedNanoClock } from '../../../src/agrona/concurrent/CachedNanoClock.js';
import { OneToOneConcurrentArrayQueue } from '../../../src/agrona/concurrent/OneToOneConcurrentArrayQueue.js';
import { Configuration } from '../../../src/driver/Configuration.js';
import type { SubscriptionLink } from '../../../src/driver/SubscriptionLink.js';
import { NetworkSubscriptionLink } from '../../../src/driver/NetworkSubscriptionLink.js';
import type { ReceiveChannelEndpoint } from '../../../src/driver/media/ReceiveChannelEndpoint.js';
import { InetSocketAddress } from '../../../src/driver/jdkNet.js';
import { PublicationImage } from '../../../src/driver/PublicationImage.js';
import { NetworkPublication } from '../../../src/driver/NetworkPublication.js';
import { DriverConductor } from '../../../src/driver/DriverConductor.js';
import { MediaDriver } from '../../../src/driver/MediaDriver.js';
import { NativeResourceAgent } from '../../../src/driver/NativeResourceAgent.js';
import type { NativeResourceAgentProxy } from '../../../src/driver/NativeResourceAgentProxy.js';
import { ThreadingMode } from '../../../src/driver/ThreadingMode.js';
import { DriverProxy } from '../../../src/client/DriverProxy.js';
import { LogBufferDescriptor } from '../../../src/client/logbuffer/LogBufferDescriptor.js';
import type { DriverConductorProxy } from '../../../src/driver/DriverConductorProxy.js';
import { freeUdpPort } from '../../support/Udp.js';

/** Ports of this file's own, where the Java test has the fixed port in the name. */
const PORTS_OF_PUBLICATIONS = Array.from({ length: 7 }, () => freeUdpPort());
const PORT_30210 = freeUdpPort();
const PORT_30220 = freeUdpPort();
const PORT_30300 = freeUdpPort();
const PORT_30330 = freeUdpPort();
const PORT_30400 = freeUdpPort();
const PORT_30440 = freeUdpPort();
const PORT_30500 = freeUdpPort();
const PORT_30501 = freeUdpPort();
const PORT_30600 = freeUdpPort();
const PORT_30601 = freeUdpPort();

const { CMD_QUEUE_CAPACITY } = Configuration;
const MAX_CYCLES = 100_000;
vi.setConfig({ testTimeout: 60_000 });

describe('DriverConductor with a full sender or receiver queue', () => {
    let ctx: MediaDriver.Context;
    let conductor: DriverConductor;
    let agent: NativeResourceAgent;
    let driverProxy: DriverProxy;
    let errors: Error[];

    function newConductor(
        senderCapacity: number,
        receiverCapacity: number,
        termLength = LogBufferDescriptor.TERM_MIN_LENGTH,
        clock: CachedNanoClock | null = null,
        epoch: CachedEpochClock | null = null,
    ): void {
        errors = [];
        const context = new MediaDriver.Context();
        if (null !== clock) {
            context.nanoClock(clock).senderCachedNanoClock(clock).receiverCachedNanoClock(clock);
        }
        if (null !== epoch) {
            context.epochClock(epoch);
        }
        ctx = context
            .threadingMode(ThreadingMode.INVOKER)
            .publicationTermBufferLength(termLength)
            .counterValuesBufferLength(2 * 1024 * 1024)
            .errorHandler({ onError: (e) => errors.push(e) })
            .senderCommandQueue(new OneToOneConcurrentArrayQueue<() => void>(senderCapacity))
            .receiverCommandQueue(new OneToOneConcurrentArrayQueue<() => void>(receiverCapacity))
            .conclude();
        // the sender and the receiver never run: their queues only fill
        agent = new NativeResourceAgent(ctx);
        (ctx.nativeResourceAgentProxy() as NativeResourceAgentProxy).nativeResourceAgent(agent);
        conductor = new DriverConductor(ctx);
        (ctx.driverConductorProxy() as DriverConductorProxy).driverConductor(conductor);
        conductor.onStart();
        driverProxy = new DriverProxy(ctx.toDriverCommands() as never, ctx.toDriverCommands()!.nextCorrelationId());
    }

    function cycle(): number {
        return conductor.doWork() + agent.doWork();
    }

    /** Cycles until what the conductor holds has not changed for a while: a command that waits keeps it busy. */
    function settle(): void {
        let unchanged = 0;
        let last = -1;
        for (let i = 0; unchanged < 30; i++) {
            expect(i, 'the conductor did not settle').toBeLessThan(MAX_CYCLES);
            cycle();
            const now = conductor.networkPublications.length + conductor.subscriptionLinks.length;
            unchanged = now === last ? unchanged + 1 : 0;
            last = now;
        }
    }

    function sizeOf(queue: OneToOneConcurrentArrayQueue<() => void> | null): number {
        return (queue as OneToOneConcurrentArrayQueue<() => void>).size();
    }

    beforeEach(() => {
        errors = [];
    });

    afterEach(() => {
        agent.onClose();
        conductor.onClose();
    });

    it('more addPublication commands than the queue holds leave every registered publication known to the sender', () => {
        newConductor(CMD_QUEUE_CAPACITY, CMD_QUEUE_CAPACITY);
        const requests = CMD_QUEUE_CAPACITY + 76;
        const base = 'aeron:udp?endpoint=127.0.0.1:';
        for (let i = 0; i < requests; i++) {
            driverProxy.addPublication(base + (PORTS_OF_PUBLICATIONS[i % 7] as number), 1000 + i);
        }

        settle();

        const queue = ctx.senderCommandQueue();
        expect(queue!.remainingCapacity()).toBe(0);
        // each registered publication is one command of the sender, and the endpoints they share one each
        const publications = conductor.networkPublications.length;
        const registrations = sizeOf(queue) - publications;
        expect(publications).toBeGreaterThan(0);
        expect(publications).toBeLessThan(requests);
        expect(publications + conductor.publicationLinks.length).toBe(2 * publications);
        expect(registrations).toBe(7); // the 7 endpoints of the 7 ports
        expect(errors).toEqual([]);

        // the sender takes its commands: the commands that waited are registered
        let command: (() => void) | null;
        while (null !== (command = queue!.poll())) {
            // the sender is not wired: the command is dropped, only the count matters
            void command;
        }
        settle();
        expect(conductor.networkPublications.length).toBeGreaterThan(publications);
        expect(errors).toEqual([]);
    });

    it('a subscription waits for room in the receiver queue and is then registered once with the receiver', () => {
        newConductor(CMD_QUEUE_CAPACITY, 4);
        for (let i = 0; i < 10; i++) {
            driverProxy.addSubscription('aeron:udp?endpoint=127.0.0.1:' + freeUdpPort(), 2000 + i);
        }

        settle();

        const queue = ctx.receiverCommandQueue();
        // every subscription link is known to the receiver: a register and an add per endpoint, two commands each
        expect(sizeOf(queue)).toBe(2 * conductor.subscriptionLinks.length);
        expect(conductor.subscriptionLinks.length).toBeLessThan(10);
        expect(errors).toEqual([]);

        for (let round = 0; round < 40 && conductor.subscriptionLinks.length < 10; round++) {
            while (null !== queue!.poll()) {
                // dropped
            }
            settle();
            expect(sizeOf(queue)).toBeLessThanOrEqual(4);
        }
        expect(conductor.subscriptionLinks.length).toBe(10);
        expect(errors).toEqual([]);
    });

    function imageState(image: PublicationImage): number {
        return (image as unknown as { _state: number })._state;
    }

    function fill(queue: OneToOneConcurrentArrayQueue<() => void>): void {
        while (queue.remainingCapacity() > 0) {
            queue.offer(() => {});
        }
    }

    function drain(queue: OneToOneConcurrentArrayQueue<() => void>): void {
        while (null !== queue.poll()) {
            // dropped
        }
    }

    // issue #44; mutation: cleanupPublication offers without the room check, or never retries
    it('a publication whose linger ends while the sender queue is full is cleaned up once the queue has room Regression', () => {
        const clock = new CachedNanoClock();
        newConductor(CMD_QUEUE_CAPACITY, CMD_QUEUE_CAPACITY, LogBufferDescriptor.TERM_MIN_LENGTH, clock);
        const queue = ctx.senderCommandQueue() as OneToOneConcurrentArrayQueue<() => void>;
        const registrationId = driverProxy.addPublication(`aeron:udp?endpoint=127.0.0.1:${PORT_30300}`, 4000);
        settle();
        expect(conductor.networkPublications.length).toBe(1);
        const publication = conductor.networkPublications[0] as NetworkPublication;
        drain(queue);

        driverProxy.removePublication(registrationId, false);
        settle();
        drain(queue);
        fill(queue);
        const full = sizeOf(queue);
        const step = Configuration.timerIntervalNs();
        for (let i = 0; i < 40 && NetworkPublication.State.DONE !== publication.state(); i++) {
            clock.advance(step);
            cycle();
            // a full queue: nothing is offered, nothing throws
            expect(sizeOf(queue)).toBe(full);
            expect(errors).toEqual([]);
        }
        // the linger has ended long ago: only the queue holds the cleanup back
        expect(publication.state()).toBe(NetworkPublication.State.DONE);
        expect(publication.hasReachedEndOfLife()).toBe(false);

        drain(queue);
        for (let i = 0; i < 10; i++) {
            clock.advance(step);
            cycle();
        }
        // the removal of the publication and the close of the endpoint, once each
        expect(sizeOf(queue)).toBe(2);
        expect(errors).toEqual([]);
    });

    it('a receive endpoint that cannot be closed because the receiver queue is full is closed once it has room Regression', () => {
        newConductor(CMD_QUEUE_CAPACITY, CMD_QUEUE_CAPACITY);
        const queue = ctx.receiverCommandQueue() as OneToOneConcurrentArrayQueue<() => void>;
        driverProxy.addSubscription(`aeron:udp?endpoint=127.0.0.1:${PORT_30400}`, 5000);
        settle();
        const link = conductor.subscriptionLinks[0] as SubscriptionLink;
        const endpoint = link.channelEndpoint() as ReceiveChannelEndpoint;
        drain(queue);
        endpoint.decRefToStream(5000);
        expect(endpoint.shouldBeClosed()).toBe(true);

        fill(queue);
        conductor.tryCloseReceiveChannelEndpoint(endpoint);
        cycle();
        expect(sizeOf(queue)).toBe(CMD_QUEUE_CAPACITY);
        expect(endpoint.shouldBeClosed()).toBe(true);

        drain(queue);
        cycle();
        expect(sizeOf(queue)).toBe(1);
        expect(endpoint.shouldBeClosed()).toBe(false); // CLOSING
        cycle();
        expect(sizeOf(queue)).toBe(1); // asked once
        expect(errors).toEqual([]);
    });
    // issue #44; mutation: onRemoveSubscription offers without the room check (it throws, the removal is half done)
    it('removing a subscription while the receiver queue is full answers the client and removes it from the receiver once the queue has room Regression', () => {
        newConductor(CMD_QUEUE_CAPACITY, CMD_QUEUE_CAPACITY);
        const queue = ctx.receiverCommandQueue() as OneToOneConcurrentArrayQueue<() => void>;
        const id = driverProxy.addSubscription(`aeron:udp?endpoint=127.0.0.1:${PORT_30210}`, 3100);
        settle();
        const endpoint = (
            conductor.subscriptionLinks[0] as SubscriptionLink
        ).channelEndpoint() as ReceiveChannelEndpoint;
        drain(queue);

        fill(queue);
        const full = sizeOf(queue);
        conductor.onRemoveSubscription(id, 77); // no throw: the client gets its response
        cycle();
        expect(conductor.subscriptionLinks.length).toBe(0);
        expect(sizeOf(queue)).toBe(full);
        expect(endpoint.shouldBeClosed()).toBe(false); // still referenced: nothing was decremented
        expect(errors).toEqual([]);

        drain(queue);
        cycle();
        // the removal of the subscription and the close of the endpoint, once each
        expect(sizeOf(queue)).toBe(2);
        expect(endpoint.shouldBeClosed()).toBe(false); // CLOSING
        cycle();
        expect(sizeOf(queue)).toBe(2);
        expect(errors).toEqual([]);
    });

    // issue #44; mutation: cleanupSubscriptionLink decrements and offers without the room check
    it('a subscription of a client that timed out while the receiver queue is full is removed from the receiver once the queue has room Regression', () => {
        const clock = new CachedNanoClock();
        const epoch = new CachedEpochClock();
        newConductor(CMD_QUEUE_CAPACITY, CMD_QUEUE_CAPACITY, LogBufferDescriptor.TERM_MIN_LENGTH, clock, epoch);
        const queue = ctx.receiverCommandQueue() as OneToOneConcurrentArrayQueue<() => void>;
        driverProxy.addSubscription(`aeron:udp?endpoint=127.0.0.1:${PORT_30220}`, 3200);
        settle();
        const link = conductor.subscriptionLinks[0] as SubscriptionLink;
        const endpoint = link.channelEndpoint() as ReceiveChannelEndpoint;
        drain(queue);

        fill(queue);
        const full = sizeOf(queue);
        const step = Configuration.timerIntervalNs() + 1; // the timer fires when the deadline has passed
        for (let i = 0; i < 100 && conductor.subscriptionLinks.length > 0; i++) {
            clock.advance(step);
            epoch.advance(Math.ceil(step / 1_000_000));
            cycle();
            expect(sizeOf(queue)).toBe(full);
        }
        // the client has timed out and the link left the conductor: only the queue holds the cleanup back
        expect(conductor.subscriptionLinks.length).toBe(0);
        expect(link.hasReachedEndOfLife()).toBe(true);
        expect(endpoint.shouldBeClosed()).toBe(false);
        expect(errors).toEqual([]);

        drain(queue);
        cycle();
        expect(sizeOf(queue)).toBe(2); // the removal and the close, once each
        cycle();
        expect(sizeOf(queue)).toBe(2);
        expect(errors).toEqual([]);
    });

    // issue #44; mutation: tryCleanupPublication closes the endpoint while another publication of it waits
    it('two publications that share a send endpoint, both cleaned up late, close the endpoint after both removals Regression', () => {
        const clock = new CachedNanoClock();
        newConductor(CMD_QUEUE_CAPACITY, CMD_QUEUE_CAPACITY, LogBufferDescriptor.TERM_MIN_LENGTH, clock);
        const queue = ctx.senderCommandQueue() as OneToOneConcurrentArrayQueue<() => void>;
        const first = driverProxy.addPublication(`aeron:udp?endpoint=127.0.0.1:${PORT_30330}`, 4100);
        const second = driverProxy.addPublication(`aeron:udp?endpoint=127.0.0.1:${PORT_30330}`, 4101);
        settle();
        expect(conductor.networkPublications.length).toBe(2);
        const publications = [...conductor.networkPublications] as NetworkPublication[];
        drain(queue);

        driverProxy.removePublication(first, false);
        driverProxy.removePublication(second, false);
        settle();
        drain(queue);
        fill(queue);
        const full = sizeOf(queue);
        const step = Configuration.timerIntervalNs() + 1; // the timer fires when the deadline has passed
        for (let i = 0; i < 60 && publications.some((p) => NetworkPublication.State.DONE !== p.state()); i++) {
            clock.advance(step);
            cycle();
            expect(sizeOf(queue)).toBe(full);
        }
        expect(publications.every((p) => NetworkPublication.State.DONE === p.state())).toBe(true);

        const proxy = (conductor as unknown as { senderProxy: object }).senderProxy as {
            removeNetworkPublication(p: NetworkPublication): void;
            closeSendChannelEndpoint(e: unknown): void;
        };
        const order: string[] = [];
        const remove = proxy.removeNetworkPublication.bind(proxy);
        const close = proxy.closeSendChannelEndpoint.bind(proxy);
        proxy.removeNetworkPublication = (p) => {
            order.push('remove');
            remove(p);
        };
        proxy.closeSendChannelEndpoint = (e) => {
            order.push('close');
            close(e);
        };
        drain(queue);
        for (let i = 0; i < 10; i++) {
            clock.advance(step);
            cycle();
        }
        // two removals and one close, and the close is the last of them
        expect(order).toEqual(['remove', 'remove', 'close']);
        expect(sizeOf(queue)).toBe(3);
        expect(errors).toEqual([]);
    });

    // issue #44; mutation: PublicationImage.onTimeEvent calls transitionToLinger without the room check
    it('an image that goes to linger while the receiver queue is full is notified once and lingers when the queue has room Regression', () => {
        const clock = new CachedNanoClock();
        newConductor(CMD_QUEUE_CAPACITY, CMD_QUEUE_CAPACITY, LogBufferDescriptor.TERM_MIN_LENGTH, clock);
        const queue = ctx.receiverCommandQueue() as OneToOneConcurrentArrayQueue<() => void>;
        driverProxy.addSubscription(`aeron:udp?endpoint=127.0.0.1:${PORT_30440}`, 5100);
        settle();
        const endpoint = (
            conductor.subscriptionLinks[0] as SubscriptionLink
        ).channelEndpoint() as ReceiveChannelEndpoint;
        drain(queue);
        const address = new InetSocketAddress('127.0.0.1', 41000);
        conductor.onCreatePublicationImage(
            17,
            5100,
            0,
            0,
            0,
            LogBufferDescriptor.TERM_MIN_LENGTH,
            1408,
            0,
            0,
            address,
            address,
            endpoint,
        );
        for (let i = 0; i < 50 && conductor.publicationImages.length === 0; i++) {
            cycle();
        }
        expect(conductor.publicationImages.length).toBe(1);
        const image = conductor.publicationImages[0] as PublicationImage;
        image.activate();
        image.deactivate();
        expect(imageState(image)).toBe(PublicationImage.State.DRAINING);
        drain(queue);

        const unavailable = vi.spyOn(conductor, 'notifyUnavailableImageLink');
        fill(queue);
        const full = sizeOf(queue);
        const step = Configuration.timerIntervalNs() + 1; // the timer fires when the deadline has passed
        for (let i = 0; i < 30; i++) {
            clock.advance(step);
            cycle();
            expect(sizeOf(queue)).toBe(full);
            expect(imageState(image)).toBe(PublicationImage.State.DRAINING);
        }
        expect(errors).toEqual([]);
        expect(unavailable).not.toHaveBeenCalled();

        drain(queue);
        clock.advance(step);
        cycle();
        expect(imageState(image)).toBe(PublicationImage.State.LINGER);
        expect(unavailable).toHaveBeenCalledTimes(1);
        expect(sizeOf(queue)).toBeGreaterThanOrEqual(1); // the cool down removal (and the close of the endpoint)
        expect(errors).toEqual([]);
    });

    function responseReferences(endpoint: ReceiveChannelEndpoint): { isEmpty(): boolean } {
        return (endpoint as unknown as { responseRefCountByStreamIdMap: { isEmpty(): boolean } })
            .responseRefCountByStreamIdMap;
    }

    /** An active image on another endpoint. */
    function activeImage(port: number, streamId: number): PublicationImage {
        driverProxy.addSubscription('aeron:udp?endpoint=127.0.0.1:' + port, streamId);
        settle();
        const link = conductor.subscriptionLinks[conductor.subscriptionLinks.length - 1] as SubscriptionLink;
        const address = new InetSocketAddress('127.0.0.1', 41001);
        conductor.onCreatePublicationImage(
            18,
            streamId,
            0,
            0,
            0,
            LogBufferDescriptor.TERM_MIN_LENGTH,
            1408,
            0,
            0,
            address,
            address,
            link.channelEndpoint() as ReceiveChannelEndpoint,
        );
        for (let i = 0; i < 50 && conductor.publicationImages.length === 0; i++) {
            cycle();
        }
        expect(conductor.publicationImages.length).toBe(1);
        const image = conductor.publicationImages[0] as PublicationImage;
        image.activate();
        return image;
    }

    /** A response subscription with a `session-id`, closed by `close` before its setup has completed. */
    function closedBeforeSetup(setup: 'pending' | 'error', close: 'command' | 'timeout'): void {
        const clock = new CachedNanoClock();
        const epoch = new CachedEpochClock();
        newConductor(CMD_QUEUE_CAPACITY, CMD_QUEUE_CAPACITY, LogBufferDescriptor.TERM_MIN_LENGTH, clock, epoch);
        const queue = ctx.receiverCommandQueue() as OneToOneConcurrentArrayQueue<() => void>;
        const registrationId = driverProxy.addSubscription(
            `aeron:udp?control-mode=response|control=127.0.0.1:${PORT_30500}|session-id=42`,
            5200,
        );
        settle();
        const link = conductor.subscriptionLinks[0] as NetworkSubscriptionLink;
        const endpoint = link.channelEndpoint() as ReceiveChannelEndpoint;
        if ('error' === setup) {
            conductor.responseSetup(registrationId, 43);
            expect(link.responseSetupState()).toBe(NetworkSubscriptionLink.ResponseSetupState.ERROR);
            expect(errors.length).toBe(1); // the session-id mismatch, which this setup is for
            errors.length = 0;
        }
        const image = activeImage(PORT_30501, 5201);
        drain(queue);
        const proxy = (conductor as unknown as { receiverProxy: object }).receiverProxy as {
            closeReceiveChannelEndpoint(e: ReceiveChannelEndpoint): void;
        };
        const closed = vi.spyOn(proxy, 'closeReceiveChannelEndpoint');
        const closes = (): number => closed.mock.calls.filter(([e]) => e === endpoint).length;

        if ('command' === close) {
            conductor.onRemoveSubscription(registrationId, 77);
        }
        const step = Configuration.timerIntervalNs() + 1;
        const turn = (): void => {
            drain(queue);
            clock.advance(step);
            if ('timeout' === close) {
                epoch.advance(Math.ceil(step / 1_000_000));
            }
            cycle();
        };
        for (let i = 0; i < 100 && 0 === closes(); i++) {
            turn();
        }
        expect(closes()).toBe(1);
        expect(responseReferences(endpoint).isEmpty()).toBe(true);

        // only now does the image drain: it goes to linger only if the timers still reach the images
        image.deactivate();
        for (let i = 0; i < 10 && PublicationImage.State.DRAINING === imageState(image); i++) {
            turn();
        }
        expect(imageState(image)).not.toBe(PublicationImage.State.DRAINING);
        expect(closes()).toBe(1);
        expect(errors).toEqual([]);
    }

    // mutation: cleanupSubscriptionLink takes the session branch for a response subscription that awaits its setup
    // (the `pending` rows fail then; the `error` rows are guards: a refused setup has no session id any more)
    it.each(['pending', 'error'] as const)(
        'closing a response subscription with a session-id whose setup is %s closes its endpoint Regression',
        (setup) => closedBeforeSetup(setup, 'command'),
    );

    it.each(['pending', 'error'] as const)(
        'a client timeout with a response subscription with a session-id whose setup is %s closes its endpoint and the timers go on Regression',
        (setup) => closedBeforeSetup(setup, 'timeout'),
    );

    // mutation: retryPendingCleanups keeps a cleanup that throws
    it('a deferred cleanup that throws is recorded once and dropped, and the others are done Regression', () => {
        newConductor(CMD_QUEUE_CAPACITY, CMD_QUEUE_CAPACITY);
        const queue = ctx.receiverCommandQueue() as OneToOneConcurrentArrayQueue<() => void>;
        const healthy = driverProxy.addSubscription(`aeron:udp?endpoint=127.0.0.1:${PORT_30600}`, 6000);
        const broken = driverProxy.addSubscription(`aeron:udp?endpoint=127.0.0.1:${PORT_30601}`, 6001);
        settle();
        const links = [...conductor.subscriptionLinks] as SubscriptionLink[];
        const endpoints = links.map((link) => link.channelEndpoint() as ReceiveChannelEndpoint);
        drain(queue);

        fill(queue);
        // the retries go from the end of the list: the broken one is retried first
        conductor.onRemoveSubscription(healthy, 77);
        conductor.onRemoveSubscription(broken, 78);
        (endpoints[1] as ReceiveChannelEndpoint).decRefToStream(6001); // its own release will now throw

        drain(queue);
        for (let i = 0; i < 5; i++) {
            cycle();
        }

        expect(errors.length).toBe(1);
        expect(String(errors[0])).toContain('unknown stream Id: 6001');
        expect((endpoints[0] as ReceiveChannelEndpoint).shouldBeClosed()).toBe(false); // CLOSING
        expect(sizeOf(queue)).toBe(2); // the removal and the close of the healthy one
    });

    // mutation: responseSetup offers to the receiver without the room check
    it('a response setup while the receiver queue is full waits for the next one and then adds the subscription once Regression', () => {
        newConductor(CMD_QUEUE_CAPACITY, CMD_QUEUE_CAPACITY);
        const queue = ctx.receiverCommandQueue() as OneToOneConcurrentArrayQueue<() => void>;
        const registrationId = driverProxy.addSubscription(
            `aeron:udp?control-mode=response|control=127.0.0.1:${PORT_30400}`,
            5000,
        );
        settle();
        const link = conductor.subscriptionLinks[0] as NetworkSubscriptionLink;
        drain(queue);
        fill(queue);

        conductor.responseSetup(registrationId, 7);

        expect(link.responseSetupState()).toBe(NetworkSubscriptionLink.ResponseSetupState.PENDING);
        expect(link.hasSessionId()).toBe(false);

        drain(queue);
        conductor.responseSetup(registrationId, 7);

        expect(link.responseSetupState()).toBe(NetworkSubscriptionLink.ResponseSetupState.COMPLETE);
        expect(link.sessionId()).toBe(7);
        expect(sizeOf(queue)).toBe(1);
        // the response reference is released: the session reference is the only one left
        const endpoint = link.channelEndpoint() as ReceiveChannelEndpoint;
        expect(responseReferences(endpoint).isEmpty()).toBe(true);
        expect(endpoint.distinctSubscriptionCount()).toBe(1);

        // the setup that is asked for again while the queue is full is dropped, not thrown
        fill(queue);
        expect(() => conductor.responseSetup(registrationId, 7)).not.toThrow();
        expect(errors).toEqual([]);
    });
});
