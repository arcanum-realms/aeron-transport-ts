// Port of aeron-system-tests/src/test/java/io/aeron/ResponseChannelsTest.java @ 1.53.3.
/*
 * Copyright 2014-2025 Real Logic Limited.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
// The drivers are embedded INVOKER drivers on the real clock (D115); `Tests.await*` are the turns of `drainUntil`,
// which has a turn cap, and `@InterruptAfter` is the timeout of the test. The Java watcher, which fails a test for an
// error that it was not told to ignore, is the check of `tests.errors()` at the end of each test.
import { describe, expect, it } from 'vitest';
import { UnsafeBuffer } from '../../src/agrona/concurrent/UnsafeBuffer.js';
import type { DirectBuffer } from '../../src/agrona/DirectBuffer.js';
import type { Aeron } from '../../src/client/Aeron.js';
import { AeronCounters } from '../../src/client/AeronCounters.js';
import { RegistrationException } from '../../src/client/exceptions/RegistrationException.js';
import { LogBufferDescriptor } from '../../src/client/logbuffer/LogBufferDescriptor.js';
import type { FragmentHandler } from '../../src/client/logbuffer/FragmentHandler.js';
import type { Header } from '../../src/client/logbuffer/Header.js';
import type { Publication } from '../../src/client/Publication.js';
import type { Subscription } from '../../src/client/Subscription.js';
import type { MediaDriver } from '../../src/driver/MediaDriver.js';
import { SystemCounterDescriptor } from '../../src/driver/status/SystemCounterDescriptor.js';
import { ResponseClient } from '../support/ResponseClient.js';
import { retryWhileClosing } from '../support/RetryWhileClosing.js';
import { ResponseServer } from '../support/ResponseServer.js';
import type { ResponseHandler } from '../support/ResponseServer.js';
import { systemTests } from '../support/SystemTests.js';
import type { SystemTests, TestNode } from '../support/SystemTests.js';
import { freeUdpPort } from '../support/Udp.js';

/** Ports of this file's own, where the Java test has the fixed port in the name. */
const PORT_5555 = freeUdpPort();
const PORT_8282 = freeUdpPort();
const PORT_10000 = freeUdpPort();
const PORT_10001 = freeUdpPort();
const PORT_10002 = freeUdpPort();
const PORT_10003 = freeUdpPort();

const DEFAULT_TERM_LENGTH = 512 * 1024;
const REQUEST_ENDPOINT = `localhost:${PORT_10000}`;
const REQUEST_STREAM_ID = 10000;
const RESPONSE_CONTROL = `localhost:${PORT_10001}`;
const RESPONSE_STREAM_ID = 10001;

interface Agent {
    doWork(): number;
}

const echoHandler: ResponseHandler = {
    onMessage(buffer, offset, length, header: Header, responsePublication: Publication): boolean {
        return 0 < responsePublication.offer(buffer, offset, length, { get: () => header.reservedValue() });
    },
};

function run(...agents: Agent[]): void {
    for (const agent of agents) {
        agent.doWork();
    }
}

function utf8(text: string): UnsafeBuffer {
    return new UnsafeBuffer(new TextEncoder().encode(text));
}

function collect(into: string[]): FragmentHandler {
    return {
        onFragment: (buffer: DirectBuffer, offset: number, length: number): void =>
            void into.push(buffer.getStringWithoutLengthUtf8(offset, length)),
    };
}

describe('ResponseChannelsTest', () => {
    let tests: SystemTests;
    let driver1: TestNode;
    let driver2: TestNode;

    function launch(name: string): void {
        tests = systemTests(name);
        const configure = (context: MediaDriver.Context): void => {
            context
                .publicationTermBufferLength(DEFAULT_TERM_LENGTH)
                .ipcTermBufferLength(DEFAULT_TERM_LENGTH)
                .publicationReservedSessionIdLow(0)
                .publicationReservedSessionIdHigh(1000);
        };
        driver1 = tests.launch((context) => {
            configure(context);
            context.publicationLingerTimeoutNs(200_000_000);
        });
        driver2 = tests.launch(configure);
    }

    /** A new client of a driver (`Aeron.connect` of the Java test). */
    function connect(node: TestNode): Aeron {
        return tests.connect(node).aeron;
    }

    function until(condition: () => boolean, what: string): Promise<void> {
        return tests.drainUntil(condition, undefined, () => what);
    }

    /** `while (!condition) idle(run(agents))`. */
    function runUntil(condition: () => boolean, what: string, ...agents: Agent[]): Promise<void> {
        return until(() => {
            if (condition()) {
                return true;
            }
            run(...agents);
            return false;
        }, what);
    }

    /** A loop of Java that runs for a time and asserts on every turn. */
    function forAWhile(ms: number, everyTurn: () => void): Promise<void> {
        const deadline = performance.now() + ms;
        return until(
            () => {
                everyTurn();
                return performance.now() > deadline;
            },
            'the end of the ' + ms + ' ms window',
        );
    }

    /** `add`, repeated while its channel is closing after the close that came just before. */
    function addWhenFree<T>(add: () => T): Promise<T> {
        return retryWhileClosing(add, (condition) => until(condition, 'the channel to be free'));
    }

    /**
     * No error of a driver or client other than the ones the test says to ignore, both now and after everything has
     * been closed. It is the last step of a test: it closes the drivers and clients.
     */
    function expectNoErrorsBut(ignored: (message: string) => boolean = () => false): void {
        expect(tests.errors().filter((e) => !ignored(String(e)))).toEqual([]);
        const all = tests.nodes.map((node) => node.errors);
        tests.close();
        expect(all.flat().filter((e) => !ignored(String(e)))).toEqual([]);
    }

    it('shouldReceiveResponsesOnAPerClientBasis', async () => {
        launch('shouldReceiveResponsesOnAPerClientBasis');
        const textA = 'hello from client A';
        const textB = 'hello from client B';
        const messageA = utf8(textA);
        const messageB = utf8(textB);
        const responsesA: string[] = [];
        const responsesB: string[] = [];

        const server = connect(driver1);
        const clientA = connect(driver1);
        const clientB = connect(driver2);
        const responseServer = new ResponseServer(
            server,
            () => echoHandler,
            REQUEST_ENDPOINT,
            REQUEST_STREAM_ID,
            RESPONSE_CONTROL,
            RESPONSE_STREAM_ID,
        );
        const responseClientA = new ResponseClient(
            clientA,
            collect(responsesA),
            REQUEST_ENDPOINT,
            REQUEST_STREAM_ID,
            RESPONSE_CONTROL,
            RESPONSE_STREAM_ID,
        );
        const responseClientB = new ResponseClient(
            clientB,
            collect(responsesB),
            REQUEST_ENDPOINT,
            REQUEST_STREAM_ID,
            RESPONSE_CONTROL,
            RESPONSE_STREAM_ID,
        );
        const agents = [responseServer, responseClientA, responseClientB];

        await runUntil(
            () => responseServer.sessionCount() >= 2 && responseClientA.isConnected() && responseClientB.isConnected(),
            'two sessions and connected clients',
            ...agents,
        );
        await runUntil(() => responseClientA.offer(messageA) >= 0, 'offer to client A', ...agents);
        await runUntil(() => responseClientB.offer(messageB) >= 0, 'offer to client B', ...agents);
        await runUntil(() => responsesA.includes(textA) && responsesB.includes(textB), 'responses', ...agents);

        expect(responsesA.length).toBe(1);
        expect(responsesB.length).toBe(1);
        expectNoErrorsBut();
    }, 10_000);

    it.each([
        [
            'aeron:udp?control-mode=response|control=localhost:10002',
            `aeron:udp?control-mode=response|control=localhost:${PORT_10002}`,
        ],
        [
            'aeron:udp?control-mode=response|control=localhost:10002|session-id=71',
            `aeron:udp?control-mode=response|control=localhost:${PORT_10002}|session-id=71`,
        ],
    ])(
        'shouldConnectResponsePublicationUsingImage %s',
        async (_title, responseChannel) => {
            launch('shouldConnectResponsePublicationUsingImage');
            const server = connect(driver2);
            const client = connect(driver1);
            const subReq = server.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10001}`, REQUEST_STREAM_ID)!;
            const subRsp = client.addSubscription(responseChannel, RESPONSE_STREAM_ID)!;
            const pubReq = client.addPublication(
                `aeron:udp?endpoint=localhost:${PORT_10001}|response-correlation-id=` + subRsp.registrationId(),
                REQUEST_STREAM_ID,
            )!;

            await tests.awaitConnected(subReq);
            await tests.awaitConnected(pubReq);

            const image = subReq.imageAtIndex(0);
            const url = responseChannel + '|response-correlation-id=' + image.correlationId();

            const pubRsp = server.addPublication(url, RESPONSE_STREAM_ID)!;
            await tests.awaitConnected(subRsp);
            await tests.awaitConnected(pubRsp);
            expectNoErrorsBut();
        },
        15_000,
    );

    // IPC is not ported (spec D54)
    it.skip('shouldConnectResponsePublicationUsingImageAndIpc', () => {});

    it('shouldCorrectlyHandleSubscriptionClosesOnPartiallyCreatedResponseSubscriptions', async () => {
        launch('shouldCorrectlyHandleSubscriptionCloses');
        const responseStreamIdB = RESPONSE_STREAM_ID + 1;
        const responseSubChannel = `aeron:udp?control-mode=response|control=localhost:${PORT_10002}|endpoint=localhost:${PORT_10003}`;
        const urlPrefix = `aeron:udp?control-mode=response|control=localhost:${PORT_10002}|response-correlation-id=`;

        const server = connect(driver1);
        const client = connect(driver1);
        const subReq = server.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10001}`, REQUEST_STREAM_ID)!;
        const subRspB = client.addSubscription(responseSubChannel, responseStreamIdB)!;

        const subRspA = client.addSubscription(responseSubChannel, RESPONSE_STREAM_ID)!;
        const pubReqA = client.addPublication(
            `aeron:udp?endpoint=localhost:${PORT_10001}|response-correlation-id=` + subRspA.registrationId(),
            REQUEST_STREAM_ID,
        )!;

        await tests.awaitConnected(subReq);
        await tests.awaitConnected(pubReqA);

        const imageA = subReq.imageAtIndex(0);
        const pubRspA = client.addPublication(urlPrefix + imageA.correlationId(), RESPONSE_STREAM_ID)!;
        await tests.awaitConnected(subRspA);
        await tests.awaitConnected(pubRspA);
        pubRspA.close();

        await until(() => !subRspA.isConnected(), 'response subscription A to disconnect');
        pubReqA.close();
        subRspA.close();

        await until(() => !subReq.isConnected(), 'request subscription to disconnect');

        const pubReqB = await addWhenFree(() =>
            client.addPublication(
                `aeron:udp?endpoint=localhost:${PORT_10001}|response-correlation-id=` + subRspB.registrationId(),
                REQUEST_STREAM_ID,
            )!,
        );
        await tests.awaitConnected(subReq);
        await tests.awaitConnected(pubReqB);

        const imageB = subReq.imageAtIndex(0);
        const pubRspB = await addWhenFree(() =>
            client.addPublication(urlPrefix + imageB.correlationId(), responseStreamIdB)!,
        );
        await tests.awaitConnected(subRspB);
        await tests.awaitConnected(pubRspB);
        pubRspB.close();

        await until(() => !subRspB.isConnected(), 'response subscription B to disconnect');
        expectNoErrorsBut();
    }, 20_000);

    it('shouldNotConnectSecondResponseSubscriptionUntilMatchingPublicationIsCreated', async () => {
        launch('shouldNotConnectSecondResponseSubscription');
        const server = connect(driver1);
        const client = connect(driver1);
        const subReq = server.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10001}`, REQUEST_STREAM_ID)!;
        const responseChannel = `aeron:udp?control-mode=response|control=localhost:${PORT_10002}`;
        const subRsp = client.addSubscription(responseChannel, RESPONSE_STREAM_ID)!;
        const subRspAux = client.addSubscription(responseChannel, RESPONSE_STREAM_ID)!;
        const pubReq = client.addPublication(
            `aeron:udp?endpoint=localhost:${PORT_10001}|response-correlation-id=` + subRsp.registrationId(),
            REQUEST_STREAM_ID,
        )!;

        await tests.awaitConnected(subReq);
        await tests.awaitConnected(pubReq);

        const image = subReq.imageAtIndex(0);
        const url = responseChannel + '|response-correlation-id=' + image.correlationId();

        const pubRsp = client.addPublication(url, RESPONSE_STREAM_ID)!;
        await tests.awaitConnected(subRsp);
        await tests.awaitConnected(pubRsp);

        await forAWhile(1_000, () => expect(subRspAux.isConnected()).toBe(false));
        expectNoErrorsBut();
    }, 15_000);

    it('shouldUseResponseCorrelationIdAsAPublicationMatchingCriteria0', async () => {
        launch('matchingCriteria0');
        const aeron = connect(driver1);
        const sub = aeron.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10000}`, 10001)!;
        const pubA = aeron.addPublication(`aeron:udp?endpoint=localhost:${PORT_10000}`, 10001)!;
        const pubB = aeron.addPublication(`aeron:udp?endpoint=localhost:${PORT_10000}`, 10001)!;

        await tests.awaitConnected(sub);
        await tests.awaitConnected(pubA);
        await tests.awaitConnected(pubB);

        expect(pubA.originalRegistrationId()).toBe(pubB.originalRegistrationId());
        expectNoErrorsBut();
    }, 10_000);

    it('shouldUseResponseCorrelationIdAsAPublicationMatchingCriteria1', async () => {
        launch('matchingCriteria1');
        const aeron = connect(driver1);
        const sub = aeron.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10000}`, 10001)!;
        const rspSub = aeron.addSubscription('aeron:udp?control-mode=response', 10001)!;
        const channel = `aeron:udp?endpoint=localhost:${PORT_10000}|response-correlation-id=` + rspSub.registrationId();
        const pubA = aeron.addPublication(channel, 10001)!;
        const pubB = aeron.addPublication(channel, 10001)!;

        await tests.awaitConnected(sub);
        await tests.awaitConnected(pubA);
        await tests.awaitConnected(pubB);

        expect(pubA.originalRegistrationId()).toBe(pubB.originalRegistrationId());
        expectNoErrorsBut();
    }, 10_000);

    it('shouldUseResponseCorrelationIdAsAPublicationMatchingCriteria2', async () => {
        launch('matchingCriteria2');
        const aeron = connect(driver1);
        const sub = aeron.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10000}`, 10001)!;
        const rspSubA = aeron.addSubscription('aeron:udp?control-mode=response', 10001)!;
        const rspSubB = aeron.addSubscription('aeron:udp?control-mode=response', 10001)!;
        const prefix = `aeron:udp?endpoint=localhost:${PORT_10000}|response-correlation-id=`;
        const pubA = aeron.addPublication(prefix + rspSubA.registrationId(), 10001)!;
        const pubB = aeron.addPublication(prefix + rspSubB.registrationId(), 10001)!;

        await tests.awaitConnected(sub);
        await tests.awaitConnected(pubA);
        await tests.awaitConnected(pubB);

        expect(pubA.originalRegistrationId()).not.toBe(pubB.originalRegistrationId());
        expectNoErrorsBut();
    }, 10_000);

    it('shouldErrorCreatingResponsePublicationWithImageThatDidNotRequestAResponseChannel', async () => {
        launch('imageDidNotRequest');
        const server = connect(driver1);
        const client = connect(driver1);
        const subReq = server.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10001}`, 10001)!;
        const pubReq = client.addPublication(`aeron:udp?endpoint=localhost:${PORT_10001}`, 10001)!;

        await tests.awaitConnected(subReq);
        await tests.awaitConnected(pubReq);

        const image = subReq.imageAtIndex(0);
        const url =
            `aeron:udp?control-mode=response|control=localhost:${PORT_10002}|response-correlation-id=` +
            image.correlationId();

        expect(() => client.addPublication(url, 10002)).toThrow();
        expectNoErrorsBut((s) => s.includes('did not request a response channel'));
    }, 10_000);

    it('shouldErrorCreatingResponsePublicationWithMissingPublicationImage', async () => {
        launch('missingPublicationImage');
        const server = connect(driver1);
        const client = connect(driver2);
        const subReq = server.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10001}`, 10001)!;
        const pubReq = client.addPublication(`aeron:udp?endpoint=localhost:${PORT_10001}`, 10001)!;

        await tests.awaitConnected(subReq);
        await tests.awaitConnected(pubReq);

        const image = subReq.imageAtIndex(0);
        const url =
            `aeron:udp?control-mode=response|control=localhost:${PORT_10002}|response-correlation-id=` +
            image.correlationId();

        expect(() => client.addPublication(url, 10002)).toThrow();
        expectNoErrorsBut((s) => s.includes('image.correlationId=') && s.includes(' not found'));
    }, 10_000);

    it('shouldErrorCreatingResponsePublicationWithUnknownImage', async () => {
        launch('unknownImage');
        const server = connect(driver1);
        const client = connect(driver2);
        const subReq = server.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10001}`, 10001)!;
        const pubReq = client.addPublication(`aeron:udp?endpoint=localhost:${PORT_10001}`, 10001)!;

        await tests.awaitConnected(subReq);
        await tests.awaitConnected(pubReq);

        const image = subReq.imageAtIndex(0);
        const wrongCorrelationId = image.correlationId() + 10;
        const url =
            `aeron:udp?control-mode=response|control=localhost:${PORT_10002}|response-correlation-id=` +
            wrongCorrelationId;

        expect(() => client.addPublication(url, 10002)).toThrow();
        expectNoErrorsBut((s) => s.includes('not found'));
    }, 10_000);

    it('shouldErrorIfResponseCorrelationIdIsMissingFromAControlModeResponsePublication', async () => {
        launch('missingResponseCorrelationId');
        const server = connect(driver1);
        const client = connect(driver2);
        const subReq = server.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10001}`, 10001)!;
        const pubReq = client.addPublication(`aeron:udp?endpoint=localhost:${PORT_10001}`, 10001)!;

        await tests.awaitConnected(subReq);
        await tests.awaitConnected(pubReq);

        const url = `aeron:udp?control-mode=response|control=localhost:${PORT_10002}`;

        expect(() => client.addPublication(url, 10002)).toThrow();
        expectNoErrorsBut((s) => s.includes('control-mode=response was specified, but no response-correlation-id set'));
    }, 10_000);

    it('shouldBeAbleToProcessMultipleTermsWithMultipleResponseChannels', async () => {
        launch('multipleTerms');
        const message = new UnsafeBuffer(new Uint8Array(4096));
        message.setMemory(0, 4096, 'x'.charCodeAt(0));
        const stopPosition = 4 * 64 * 1024 + 1;

        let pubACount = 0;
        let pubBCount = 0;
        let subACount = 0n;
        let subBCount = 0n;
        const recvA: FragmentHandler = {
            onFragment: (_b, _o, _l, header: Header): void => void (subACount = header.reservedValue()),
        };
        const recvB: FragmentHandler = {
            onFragment: (_b, _o, _l, header: Header): void => void (subBCount = header.reservedValue()),
        };

        const server = connect(driver1);
        const clientA = connect(driver1);
        const clientB = connect(driver2);
        const responseServer = new ResponseServer(
            server,
            () => echoHandler,
            REQUEST_ENDPOINT,
            REQUEST_STREAM_ID,
            RESPONSE_CONTROL,
            RESPONSE_STREAM_ID,
            null,
            'aeron:udp?term-length=64k',
        );
        const responseClientA = new ResponseClient(
            clientA,
            recvA,
            REQUEST_ENDPOINT,
            REQUEST_STREAM_ID,
            RESPONSE_CONTROL,
            RESPONSE_STREAM_ID,
            'aeron:udp?term-length=64k',
        );
        const responseClientB = new ResponseClient(
            clientB,
            recvB,
            REQUEST_ENDPOINT,
            REQUEST_STREAM_ID,
            RESPONSE_CONTROL,
            RESPONSE_STREAM_ID,
            'aeron:udp?term-length=64k',
        );
        const agents = [responseServer, responseClientA, responseClientB];

        await runUntil(
            () => responseServer.sessionCount() >= 2 && responseClientA.isConnected() && responseClientB.isConnected(),
            'two sessions and connected clients',
            ...agents,
        );

        let subAStopPosition = 0;
        let subBStopPosition = 0;
        const pubA = responseClientA.publication();
        const pubB = responseClientB.publication();
        const positionOf = (client: ResponseClient): number => client.subscription().imageAtIndex(0).position();

        await until(() => {
            if (!(
                pubA.position() < stopPosition ||
                positionOf(responseClientA) < subAStopPosition ||
                pubB.position() < stopPosition ||
                positionOf(responseClientB) < subBStopPosition
            )) {
                return true;
            }

            run(...agents);

            if (pubA.position() < stopPosition) {
                pubA.offer(message, 0, pubA.maxPayloadLength(), { get: () => pubACount++ });
            }
            subAStopPosition = pubA.position();

            if (pubB.position() < stopPosition) {
                pubB.offer(message, 0, pubB.maxPayloadLength(), { get: () => pubBCount++ });
            }
            subBStopPosition = pubB.position();

            return false;
        }, 'both response streams to pass four terms');

        expect(subACount).toBe(BigInt(pubACount - 1));
        expect(subBCount).toBe(BigInt(pubBCount - 1));
        expectNoErrorsBut();
    }, 10_000);

    it('shouldErrorIfNoResponseSubscriptionFound', () => {
        launch('noResponseSubscription');
        const aeron = connect(driver1);
        const rspSub = aeron.addSubscription('aeron:udp?control-mode=response', 10001)!;
        const wrongCorrelationId = rspSub.registrationId() + 10;

        expect(() =>
            aeron.addPublication(
                `aeron:udp?endpoint=localhost:${PORT_10000}|response-correlation-id=` + wrongCorrelationId,
                10001,
            ),
        ).toThrow();
        expectNoErrorsBut((s) => s.includes('unable to find response subscription'));
    }, 10_000);

    it('shouldHandleMultipleConnectionsToTheResponseChannel', async () => {
        launch('multipleConnections');
        const server = connect(driver1);
        const client = connect(driver1);
        const responseChannel = `aeron:udp?control-mode=response|control=localhost:${PORT_10002}`;
        const subReq = server.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10001}`, REQUEST_STREAM_ID)!;
        const subRsp = client.addSubscription(responseChannel, RESPONSE_STREAM_ID)!;
        const pubReq = client.addPublication(
            `aeron:udp?endpoint=localhost:${PORT_10001}|response-correlation-id=` + subRsp.registrationId(),
            REQUEST_STREAM_ID,
        )!;

        await tests.awaitConnected(subReq);
        await tests.awaitConnected(pubReq);

        const image = subReq.imageAtIndex(0);
        const url = responseChannel + '|response-correlation-id=' + image.correlationId();

        const pubRspA = client.addPublication(url, RESPONSE_STREAM_ID)!;
        await tests.awaitConnected(subRsp);
        await tests.awaitConnected(pubRspA);

        const pubRspB = client.addPublication(url, RESPONSE_STREAM_ID)!;
        await tests.awaitConnected(pubRspB);

        expect(pubRspA.originalRegistrationId()).toBe(pubRspB.originalRegistrationId());
        expectNoErrorsBut();
    }, 15_000);

    it.each([
        [
            'aeron:udp?endpoint=localhost:8282 aeron:udp?endpoint=localhost:8282|control-mode=response',
            `aeron:udp?endpoint=localhost:${PORT_8282}`,
            `aeron:udp?endpoint=localhost:${PORT_8282}|control-mode=response`,
        ],
        [
            'aeron:udp?control=localhost:8282 aeron:udp?control=localhost:8282|control-mode=response',
            `aeron:udp?control=localhost:${PORT_8282}`,
            `aeron:udp?control=localhost:${PORT_8282}|control-mode=response`,
        ],
        [
            'aeron:udp?control=localhost:8282 aeron:udp?control-mode=response|control=localhost:8282',
            `aeron:udp?control=localhost:${PORT_8282}`,
            `aeron:udp?control-mode=response|control=localhost:${PORT_8282}`,
        ],
        [
            'aeron:udp?endpoint=localhost:5555|control-mode=response aeron:udp?endpoint=localhost:5555',
            `aeron:udp?endpoint=localhost:${PORT_5555}|control-mode=response`,
            `aeron:udp?endpoint=localhost:${PORT_5555}`,
        ],
        [
            'aeron:udp?control=localhost:5555|control-mode=response aeron:udp?control=localhost:5555',
            `aeron:udp?control=localhost:${PORT_5555}|control-mode=response`,
            `aeron:udp?control=localhost:${PORT_5555}`,
        ],
        [
            'aeron:udp?control-mode=response|control=localhost:5555 aeron:udp?control=localhost:5555',
            `aeron:udp?control-mode=response|control=localhost:${PORT_5555}`,
            `aeron:udp?control=localhost:${PORT_5555}`,
        ],
    ])('shouldRejectSubscriptionIfResponseConfigurationDoesNotMatch %s', (_title, channel1, channel2) => {
        launch('responseConfigurationDoesNotMatch');
        const streamId = 42;
        const aeron = connect(driver1);
        expect(aeron.addSubscription(channel1, streamId)).not.toBeNull();

        let exception: unknown = null;
        try {
            aeron.addSubscription(channel2, streamId);
        } catch (ex) {
            exception = ex;
        }

        expect(exception?.constructor).toBe(RegistrationException);
        expect((exception as Error).message).toContain(
            'option conflicts with existing subscription: isResponse=' +
                channel2.includes('control-mode=response') +
                ' existingChannel=' +
                channel1 +
                ' channel=' +
                channel2,
        );
        expectNoErrorsBut((s) => s.includes('option conflicts with existing subscription'));
    });

    it.each(['what', '-2', '-3'])('shouldRejectPublicationsWithBadResponseCorrelationIds %s', (rci) => {
        launch('badResponseCorrelationIds');
        const aeron = connect(driver1);
        const channel =
            `aeron:udp?endpoint=localhost:${PORT_8282}|control-mode=response|response-correlation-id=` + rci;

        expect(() => aeron.addExclusivePublication(channel, 42)).toThrow(RegistrationException);
        expectNoErrorsBut((s) =>
            s.includes("invalid response-correlation-id, must be a number greater than or equal to -1, or 'prototype'"),
        );
    });

    it.each([true, false])(
        'shouldCreateNewSendChannelWithoutPrototype %s',
        async (usePrototype) => {
            launch('newSendChannelWithoutPrototype');
            const responsesA: string[] = [];

            const server = connect(driver1);
            const clientA = connect(driver1);
            const clientB = connect(driver2);
            const responseServer = new ResponseServer(
                server,
                () => echoHandler,
                REQUEST_ENDPOINT,
                REQUEST_STREAM_ID,
                RESPONSE_CONTROL,
                RESPONSE_STREAM_ID,
            );
            responseServer.usePrototype(usePrototype);
            const counters = driver1.driver.context().countersManager()!;
            const sendChannelLabel = (): string | null => {
                let result: string | null = null;
                counters.forEachMetaData((_counterId, typeId, _keyBuffer, label) => {
                    if (
                        AeronCounters.DRIVER_SEND_CHANNEL_STATUS_TYPE_ID === typeId &&
                        label.includes('control-mode=response')
                    ) {
                        result = label;
                    }
                });
                return result;
            };

            const responseClientA = new ResponseClient(
                clientA,
                collect(responsesA),
                REQUEST_ENDPOINT,
                REQUEST_STREAM_ID,
                RESPONSE_CONTROL,
                RESPONSE_STREAM_ID,
            );

            await runUntil(
                () => responseServer.sessionCount() >= 1 && responseClientA.isConnected(),
                'a session and a connected client A',
                responseServer,
                responseClientA,
            );
            const hello = utf8('hello from clientA');
            await runUntil(
                () => responseClientA.offer(hello) >= 0,
                'offer to client A',
                responseServer,
                responseClientA,
            );
            await runUntil(() => responsesA.length > 0, 'responses', responseServer, responseClientA);

            run(responseClientA);
            const firstSendChannelLabel = sendChannelLabel();
            responseClientA.close();

            await until(() => {
                run(responseServer);
                let publishers = 0;
                counters.forEachMetaData((_counterId, typeId, _keyBuffer, label) => {
                    if (AeronCounters.DRIVER_PUBLISHER_POS_TYPE_ID === typeId && !label.includes('prototype')) {
                        publishers++;
                    }
                });
                return 0 === publishers;
            }, 'the publishers to be closed');

            const responseClientB = new ResponseClient(
                clientB,
                { onFragment: () => {} },
                REQUEST_ENDPOINT,
                REQUEST_STREAM_ID,
                RESPONSE_CONTROL,
                RESPONSE_STREAM_ID,
            );
            await runUntil(
                () => responseServer.sessionCount() >= 1 && responseClientB.isConnected(),
                'a session and a connected client B',
                responseServer,
                responseClientB,
            );
            const secondSendChannelLabel = sendChannelLabel();
            responseClientB.close();

            expect(firstSendChannelLabel).not.toBeNull();
            if (usePrototype) {
                expect(secondSendChannelLabel).toBe(firstSendChannelLabel);
            } else {
                expect(secondSendChannelLabel).not.toBe(firstSendChannelLabel);
            }
            expectNoErrorsBut();
        },
        10_000,
    );

    it.each([256 * 1024, 1024 * 1024, 16 * 1024 * 1024, DEFAULT_TERM_LENGTH])(
        'shouldUseSpecifiedTermLengthWhenUsingPrototype %s',
        async (termLength) => {
            launch('specifiedTermLength');
            const server = connect(driver1);
            const client = connect(driver1);
            const responseChannel = `aeron:udp?control-mode=response|control=localhost:${PORT_10002}`;
            const subReq = server.addSubscription(`aeron:udp?endpoint=localhost:${PORT_10001}`, REQUEST_STREAM_ID)!;
            const protoRspPub = server.addExclusivePublication(
                responseChannel + '|response-correlation-id=prototype',
                RESPONSE_STREAM_ID,
            )!;
            const subRsp = client.addSubscription(responseChannel, RESPONSE_STREAM_ID)!;
            const pubReq = client.addPublication(
                `aeron:udp?endpoint=localhost:${PORT_10001}|term-length=128k|response-correlation-id=` +
                    subRsp.registrationId(),
                REQUEST_STREAM_ID,
            )!;

            protoRspPub.revokeOnClose();
            expect(protoRspPub.termBufferLength()).toBe(LogBufferDescriptor.TERM_MIN_LENGTH);

            await tests.awaitConnected(subReq);
            await tests.awaitConnected(pubReq);

            const image = subReq.imageAtIndex(0);
            expect(image.termBufferLength()).toBe(pubReq.termBufferLength());
            let url = responseChannel + '|response-correlation-id=' + image.correlationId();
            if (DEFAULT_TERM_LENGTH !== termLength) {
                url += '|term-length=' + termLength;
            }

            const pubRsp = server.addPublication(url, RESPONSE_STREAM_ID)!;
            await tests.awaitConnected(subRsp);
            await tests.awaitConnected(pubRsp);
            expect(pubRsp.termBufferLength()).toBe(termLength);
            expect(subRsp.imageAtIndex(0).termBufferLength()).toBe(termLength);
            expectNoErrorsBut();
        },
        15_000,
    );

    it('shouldErrorCompletingUdpResponseSubscriptionSetupOnSessionMismatch', async () => {
        launch('sessionMismatch');
        const reqChannel = `aeron:udp?endpoint=localhost:${PORT_10001}`;
        const rspChannel = `aeron:udp?control=localhost:${PORT_10002}|control-mode=response`;

        const server = connect(driver2);
        const client = connect(driver1);
        const reqSub: Subscription = server.addSubscription(reqChannel, 22201)!;
        const rspSub = client.addSubscription(rspChannel + '|session-id=42', 22202)!;
        const reqPub = client.addExclusivePublication(
            reqChannel + '|response-correlation-id=' + rspSub.registrationId(),
            22201,
        )!;

        await tests.awaitConnected(reqSub);
        await tests.awaitConnected(reqPub);

        const image = reqSub.imageAtIndex(0);
        const url = rspChannel + '|response-correlation-id=' + image.correlationId() + '|session-id=555';

        const rspPub = server.addExclusivePublication(url, 22202)!;
        await until(
            () => client.countersReader().getCounterValue(SystemCounterDescriptor.ERRORS.id()) === 1,
            'the error to be counted',
        );

        expect(rspPub.isConnected()).toBe(false);
        expect(rspSub.isConnected()).toBe(false);
        expectNoErrorsBut((s) => s.includes('failed to setup response subscription'));
    }, 10_000);

    // IPC is not ported (spec D54)
    it.skip('shouldErrorAddingResponseIpcPublicationOnSessionMismatch', () => {});
});
