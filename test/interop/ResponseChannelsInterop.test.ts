// Interop tests of the response channels (`control-mode=response`): a requester and a server, one in TypeScript and one
// in Aeron C 1.53.3 with its own media driver, in both directions, over real UDP on the loopback. The requester opens
// its response subscription first and names it in the request publication (Rune's order); the server makes a response
// publication from the correlation id of each request image and echoes each request on it. Every row checks the
// contents on the side that reads, and that each side read exactly the messages meant for it, in order.
import { afterEach, describe, expect, it } from 'vitest';
import type { DirectBuffer } from '../../src/agrona/DirectBuffer.js';
import { RegistrationException } from '../../src/client/exceptions/RegistrationException.js';
import type { Header } from '../../src/client/logbuffer/Header.js';
import type { Publication } from '../../src/client/Publication.js';
import { ResponseClient } from '../support/ResponseClient.js';
import { ResponseServer } from '../support/ResponseServer.js';
import {
    Consumed,
    Producer,
    SystemNode,
    checkMessage,
    lengths,
    plan,
    sequences,
    type Plan,
} from '../support/SystemRig.js';
import { isChannelClosing } from '../support/RetryWhileClosing.js';
import { freeUdpPort } from '../support/Udp.js';
import { InteropEnv, driveUntil, interopAvailable, interopSkipReason } from './InteropRig.js';
import type { ChildHandle } from './InteropRig.js';

const REQUEST_STREAM_ID = 10000;
const RESPONSE_STREAM_ID = 10001;
const COUNT = 1000;
const SECOND_FIRST = 100_000;
const CAP_MS = 60_000;

const SIZES: [string, number[]][] = [
    ['small', [100]],
    ['fragmented', [3000, 5000, 8000]],
];

interface Channels {
    readonly requestEndpoint: string;
    readonly responseControl: string;
    readonly request: string;
    readonly response: string;
}

function channels(): Channels {
    const requestEndpoint = '127.0.0.1:' + freeUdpPort();
    const responseControl = '127.0.0.1:' + freeUdpPort();
    return {
        requestEndpoint,
        responseControl,
        request: 'aeron:udp?endpoint=' + requestEndpoint,
        response: 'aeron:udp?control-mode=response|control=' + responseControl,
    };
}

function planOf(sizes: readonly number[], first: number): Plan {
    return plan(first, COUNT, (sequence) => sizes[sequence % sizes.length] as number);
}

describe.skipIf(!interopAvailable)(
    'Response channel interop between TypeScript and Aeron C' + (interopSkipReason ?? ''),
    () => {
        const env = new InteropEnv();

        // the nodes are closers of the environment, which runs every closer even when one throws
        afterEach((context) => {
            env.dispose(context.task.result?.state === 'fail');
        });

        function node(): SystemNode {
            const result = new SystemNode();
            env.onDispose(() => result.close());
            return result;
        }

        /** Fails at once, with all the helper printed, when it has exited: a helper that serves must stay. */
        function expectRunning(helper: ChildHandle): void {
            if (helper.hasExited()) {
                throw new Error(helper.name + ' ended early: ' + helper.dump());
            }
        }

        /** Whether the helper has printed `event`; fails at once when it exited without it. */
        function printed(helper: ChildHandle, event: string): boolean {
            if (helper.count(event) > 0) {
                return true;
            }
            expectRunning(helper);
            return false;
        }

        async function cServer(ch: Channels, sizes: readonly number[], extra: string[] = []): Promise<ChildHandle> {
            const dir = await env.startDriver();
            const server = env.startHelper('interop_response_server', dir, [
                '-c',
                ch.request,
                '-R',
                ch.response,
                '-S',
                sizes.join(','),
                ...extra,
            ]);
            await env.waitForEvent(server, 'ready');
            return server;
        }

        /** A TS requester with what it sends and what it reads. */
        class TsRequester {
            public readonly consumed = new Consumed();
            public readonly client: ResponseClient;
            private producer: Producer | null = null;

            public readonly work: Plan;
            private readonly maxLength: number;
            public readonly node: SystemNode;

            public constructor(ch: Channels, work: Plan, maxLength: number, node: SystemNode) {
                this.work = work;
                this.maxLength = maxLength;
                this.node = node;
                this.client = new ResponseClient(
                    node.aeron,
                    this.consumed.assembler,
                    ch.requestEndpoint,
                    REQUEST_STREAM_ID,
                    ch.responseControl,
                    RESPONSE_STREAM_ID,
                );
            }

            /** Set for a requester that connects right after one on the same channels has closed. */
            public retriesClosing = false;

            /** One turn: poll the responses and, once connected, offer requests. */
            public step(): boolean {
                try {
                    this.client.doWork();
                } catch (e) {
                    // the deadline is the one of the wait that steps the requester
                    if (this.retriesClosing && isChannelClosing(e)) {
                        return false;
                    }
                    throw e;
                }
                if (this.client.isConnected()) {
                    this.producer ??= new Producer(this.client.publication(), this.work, this.maxLength);
                    this.producer.offerSome(8);
                }
                return this.consumed.sequences.length >= this.work.count;
            }

            public expectOwnResponses(): void {
                expect(this.consumed.problems).toEqual([]);
                expect(this.consumed.sequences).toEqual(sequences(this.work.first, this.work.count));
                expect(this.consumed.lengths).toEqual(lengths(this.work));
                expect(new Set(this.consumed.sessionIds).size).toBe(1);
                expect(this.node.errors.map(String)).toEqual([]);
            }
        }

        /** A TS server that echoes and keeps the sequence numbers that each of its sessions sent. */
        class TsServer {
            public readonly requests = new Map<number, number[]>();
            public readonly problems: Error[] = [];
            public readonly responseSessionIds: number[] = [];
            public readonly node: SystemNode;
            public readonly server: ResponseServer;

            public constructor(ch: Channels) {
                this.node = node();
                this.server = new ResponseServer(
                    this.node.aeron,
                    () => ({
                        onMessage: (
                            buffer: DirectBuffer,
                            offset: number,
                            length: number,
                            header: Header,
                            publication: Publication,
                        ): boolean => this.echo(buffer, offset, length, header, publication),
                    }),
                    ch.requestEndpoint,
                    REQUEST_STREAM_ID,
                    ch.responseControl,
                    RESPONSE_STREAM_ID,
                );
                this.server.doWork();
            }

            private echo(
                buffer: DirectBuffer,
                offset: number,
                length: number,
                header: Header,
                publication: Publication,
            ): boolean {
                if (publication.offer(buffer, offset, length) <= 0) {
                    return false;
                }

                const sequence = checkMessage(buffer, offset, length);
                if (sequence instanceof Error) {
                    this.problems.push(sequence);
                } else {
                    let seen = this.requests.get(header.sessionId());
                    if (undefined === seen) {
                        seen = [];
                        this.requests.set(header.sessionId(), seen);
                        this.responseSessionIds.push(publication.sessionId());
                    }
                    seen.push(sequence);
                }

                return true;
            }

            public async runUntil(condition: () => boolean, what: string): Promise<void> {
                await driveUntil(
                    () => {
                        for (let i = 0; i < 8; i++) {
                            this.server.doWork();
                        }
                        return condition();
                    },
                    what,
                    CAP_MS,
                );
            }
        }

        async function cRequester(ch: Channels, sizes: readonly number[], first: number): Promise<ChildHandle> {
            const dir = await env.startDriver();
            return env.startHelper('interop_response_requester', dir, [
                '-c',
                ch.request,
                '-R',
                ch.response,
                '-n',
                String(COUNT),
                '-f',
                String(first),
                '-S',
                sizes.join(','),
            ]);
        }

        function expectAnswered(requester: ChildHandle): number {
            const summary = requester.ofKind('summary')[0];
            expect(summary).toMatchObject({ sent: COUNT, received: COUNT, errors: 0, firstError: '' });
            return summary?.responseSessionId as number;
        }

        it.each(SIZES)('typeScriptRequestsAndCAnswers %s', async (_name, sizes) => {
            const ch = channels();
            const server = await cServer(ch, sizes);
            const requester = new TsRequester(ch, planOf(sizes, 0), Math.max(...sizes), node());

            await driveUntil(
                () => {
                    expectRunning(server);
                    return requester.step();
                },
                'all the responses',
                CAP_MS,
            );

            requester.expectOwnResponses();
            server.closeInput();
            const summary = await env.waitForEvent(server, 'summary');
            expect(summary).toMatchObject({ received: COUNT, errors: 0, firstError: '' });
        });

        it.each(SIZES)('cRequestsAndTypeScriptAnswers %s', async (_name, sizes) => {
            const ch = channels();
            const server = new TsServer(ch);
            const requester = await cRequester(ch, sizes, 0);

            await server.runUntil(() => printed(requester, 'summary'), 'the summary of the C requester');

            expectAnswered(requester);
            expect(server.problems).toEqual([]);
            expect([...server.requests.values()]).toEqual([sequences(0, COUNT)]);
            expect(server.node.errors.map(String)).toEqual([]);
        });

        it.each(SIZES)('twoTypeScriptRequestersEachGetOnlyTheirOwnReplies %s', async (_name, sizes) => {
            const ch = channels();
            const server = await cServer(ch, sizes);
            const a = new TsRequester(ch, planOf(sizes, 0), Math.max(...sizes), node());
            const b = new TsRequester(ch, planOf(sizes, SECOND_FIRST), Math.max(...sizes), node());

            await driveUntil(
                () => {
                    expectRunning(server);
                    const doneA = a.step();
                    const doneB = b.step();
                    return doneA && doneB;
                },
                'all the responses of both requesters',
                CAP_MS,
            );

            a.expectOwnResponses();
            b.expectOwnResponses();
            expect(a.consumed.sessionIds[0]).not.toBe(b.consumed.sessionIds[0]);
            expect(server.count('open')).toBe(2);
        });

        // two connections of one process: one driver, one receive endpoint, one stream, told apart by the session only
        it.each(SIZES)('twoRequestersOnOneNodeEachGetOnlyTheirOwnReplies %s', async (_name, sizes) => {
            const ch = channels();
            const server = await cServer(ch, sizes);
            const own = node();
            const a = new TsRequester(ch, planOf(sizes, 0), Math.max(...sizes), own);
            const b = new TsRequester(ch, planOf(sizes, SECOND_FIRST), Math.max(...sizes), own);

            await driveUntil(
                () => {
                    expectRunning(server);
                    const doneA = a.step();
                    const doneB = b.step();
                    return doneA && doneB;
                },
                'all the responses of both requesters',
                CAP_MS,
            );

            a.expectOwnResponses();
            b.expectOwnResponses();
            expect(a.consumed.sessionIds[0]).not.toBe(b.consumed.sessionIds[0]);
            expect(server.count('open')).toBe(2);
        });

        it.each(SIZES)('twoCRequestersEachGetOnlyTheirOwnReplies %s', async (_name, sizes) => {
            const ch = channels();
            const server = new TsServer(ch);
            const a = await cRequester(ch, sizes, 0);
            const b = await cRequester(ch, sizes, SECOND_FIRST);

            await server.runUntil(() => {
                const doneA = printed(a, 'summary');
                const doneB = printed(b, 'summary');
                return doneA && doneB;
            }, 'both C requesters');

            expect(expectAnswered(a)).not.toBe(expectAnswered(b));
            expect(server.problems).toEqual([]);
            const bySequence = [...server.requests.values()].sort((x, y) => (x[0] as number) - (y[0] as number));
            expect(bySequence).toEqual([sequences(0, COUNT), sequences(SECOND_FIRST, COUNT)]);
            expect(server.node.errors.map(String)).toEqual([]);
        });

        it.each(SIZES)('aTypeScriptRequesterThatConnectsAgainGetsANewResponseSession %s', async (_name, sizes) => {
            const ch = channels();
            const server = await cServer(ch, sizes);
            const own = node();
            const first = new TsRequester(ch, planOf(sizes, 0), Math.max(...sizes), own);
            await driveUntil(
                () => {
                    expectRunning(server);
                    return first.step();
                },
                'all the first responses',
                CAP_MS,
            );
            first.expectOwnResponses();

            first.client.close();
            await driveUntil(() => printed(server, 'close'), 'the end of the first session', CAP_MS);

            const second = new TsRequester(ch, planOf(sizes, SECOND_FIRST), Math.max(...sizes), own);
            second.retriesClosing = true;
            await driveUntil(
                () => {
                    expectRunning(server);
                    return second.step();
                },
                'all the second responses',
                CAP_MS,
            );
            second.expectOwnResponses();

            const [openA, openB] = server.ofKind('open');
            expect(openB?.responseSessionId).not.toBe(openA?.responseSessionId);
            expect(server.ofKind('close')[0]?.correlationId).toBe(openA?.correlationId);
            expect(second.consumed.sessionIds[0]).not.toBe(first.consumed.sessionIds[0]);
        });

        it.each(SIZES)('aCRequesterThatConnectsAgainGetsANewResponseSession %s', async (_name, sizes) => {
            const ch = channels();
            const server = new TsServer(ch);
            const first = await cRequester(ch, sizes, 0);
            await server.runUntil(() => printed(first, 'summary'), 'the first C requester');
            const firstSession = expectAnswered(first);

            first.closeInput();
            await server.runUntil(() => 0 === server.server.sessionCount(), 'the end of the first session');

            const second = await cRequester(ch, sizes, SECOND_FIRST);
            await server.runUntil(() => printed(second, 'summary'), 'the second C requester');

            expect(expectAnswered(second)).not.toBe(firstSession);
            expect(server.problems).toEqual([]);
            expect(server.responseSessionIds.length).toBe(2);
            expect(server.node.errors.map(String)).toEqual([]);
        });

        it('aWrongCorrelationIdIsAnErrorForTheTypeScriptServer', async () => {
            const ch = channels();
            const own = node();
            const subscription = own.aeron.addSubscription(ch.request, REQUEST_STREAM_ID)!;
            const requester = await cRequester(ch, [100], 0);
            await driveUntil(
                () => {
                    expectRunning(requester);
                    return subscription.imageCount() > 0;
                },
                'the request image',
                CAP_MS,
            );
            const wrong = subscription.imageAtIndex(0).correlationId() + 1_000_000;

            let exception: unknown = null;
            try {
                own.aeron.addPublication(ch.response + '|response-correlation-id=' + wrong, RESPONSE_STREAM_ID);
            } catch (e) {
                exception = e;
            }

            expect(exception).toBeInstanceOf(RegistrationException);
            expect((exception as Error).message).toContain('image.correlationId=' + wrong + ' not found');
        });

        it('aWrongCorrelationIdIsAnErrorForTheCServer', async () => {
            const ch = channels();
            const server = await cServer(ch, [100], ['-W']);
            const requester = new TsRequester(ch, planOf([100], 0), 100, node());

            await driveUntil(
                () => {
                    requester.step();
                    return printed(server, 'error');
                },
                'the error of the C server',
                CAP_MS,
            );

            expect(server.ofKind('error')[0]?.message).toContain('not found');
            expect(requester.consumed.sequences).toEqual([]);
        });
    },
);
