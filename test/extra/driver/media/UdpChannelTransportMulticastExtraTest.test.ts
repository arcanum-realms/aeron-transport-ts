// Extra tests of phase 3, T6 (port-only, D119): two multicast transports on one port and different groups, on a real
// socket on the loopback interface. Java's `DatagramChannel` turns IP_MULTICAST_ALL off, so a socket bound to the wildcard
// address sees only the groups it joined; node cannot set the option, and a socket bound to the wildcard address of Linux
// sees the datagrams of every group that any socket of the host has joined. On Linux the transport therefore binds a
// multicast socket to the group address, where the kernel does the filtering (IPv4, and IPv6 with the scope of the
// interface for a link-local group). Elsewhere it binds the wildcard address, as Java: those kernels filter by the groups
// a socket joined, and macOS refuses every send of a socket bound to a group.
import dgram from 'node:dgram';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnsafeBuffer } from '../../../../src/agrona/concurrent/UnsafeBuffer.js';
import { InetSocketAddress } from '../../../../src/driver/jdkNet.js';
import { MediaDriver } from '../../../../src/driver/MediaDriver.js';
import type { PortManager } from '../../../../src/driver/media/PortManager.js';
import { UdpChannel } from '../../../../src/driver/media/UdpChannel.js';
import { UdpChannelTransport } from '../../../../src/driver/media/UdpChannelTransport.js';
import { freeUdpPort, waitUntilTurns } from '../../../support/Udp.js';

const PORT = freeUdpPort();
const IS_LINUX = 'linux' === process.platform;
/** The name of the loopback interface. */
const LOOPBACK_NAME = UdpChannel.parse('aeron:udp?endpoint=224.20.30.39:' + PORT + '|interface=127.0.0.1')
    .localInterface()!
    .getName();

interface Family {
    readonly name: string;
    readonly groupA: string;
    readonly groupB: string;
    readonly endpoint: (group: string) => string;
    readonly interface: string;
}

const IPV4: Family = {
    name: 'IPv4',
    groupA: '239.192.11.87',
    groupB: '239.192.11.91',
    endpoint: (group) => group,
    interface: '127.0.0.1',
};
const IPV6: Family = {
    name: 'IPv6',
    groupA: 'ff05::11:87',
    groupB: 'ff05::11:91',
    endpoint: (group) => '[' + group + ']',
    interface: '[::1]',
};
const IPV6_LINK_LOCAL: Family = {
    name: 'IPv6 link-local',
    groupA: 'ff02::11:87',
    groupB: 'ff02::11:91',
    endpoint: (group) => '[' + group + ']',
    interface: '[::1]',
};

/** Resolves when the socket is bound; rejects when its bind fails (no IPv6 on the host). */
function listening(socket: dgram.Socket): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        socket.once('listening', () => resolve());
        socket.once('error', reject);
    });
}

/** Whether this host passes IPv6 multicast over an interface: a datagram to `group` is received by a socket that joined it. */
async function ipv6MulticastWorks(group: string, interfaceName = LOOPBACK_NAME): Promise<boolean> {
    const receiver = dgram.createSocket({ type: 'udp6', reuseAddr: true });
    const sender = dgram.createSocket({ type: 'udp6' });
    receiver.on('error', () => {});
    sender.on('error', () => {});
    let got = false;
    try {
        receiver.on('message', () => (got = true));
        receiver.bind(0);
        await listening(receiver);
        receiver.addMembership(group, '::%' + interfaceName);
        sender.bind(0);
        await listening(sender);
        sender.setMulticastInterface('::%' + interfaceName);
        sender.setMulticastLoopback(true);
        sender.send('x', receiver.address().port, group);
        await waitUntilTurns(() => got, 'the probe datagram', 50_000);
    } catch {
        return false;
    } finally {
        receiver.close();
        sender.close();
    }
    return got;
}

// a host may pass one scope only: macOS has no route for a site-local group over `lo0`, and has one for a link-local group
const ipv6Works = await ipv6MulticastWorks('ff05::11:77');
const ipv6LinkLocalWorks = await ipv6MulticastWorks('ff02::11:77');
// the interface that a channel without `interface=` gets (issue #61): IPv6 multicast must work over it for those rows
const defaultInterfaceName =
    UdpChannel.parse('aeron:udp?endpoint=[ff02::11:87]:' + PORT)
        .localInterface()
        ?.getName() ?? null;
const ipv6WorksOverDefaultInterface =
    null !== defaultInterfaceName &&
    (LOOPBACK_NAME === defaultInterfaceName
        ? ipv6LinkLocalWorks
        : await ipv6MulticastWorks('ff02::11:77', defaultInterfaceName));

const noPortManager: PortManager = {
    getManagedPort: (_channel, address) => address,
    freeManagedPort: () => {},
};

class TestTransport extends UdpChannelTransport {
    public constructor(
        udpChannel: UdpChannel,
        context: MediaDriver.Context,
        connectAddress: InetSocketAddress | null = null,
    ) {
        super(udpChannel, udpChannel.remoteData(), udpChannel.remoteData(), connectAddress, noPortManager, context);
    }
}

let context: MediaDriver.Context;
let transports: TestTransport[];

function open(family: Family, group: string, withInterface = true): TestTransport {
    const transport = new TestTransport(
        UdpChannel.parse(
            'aeron:udp?endpoint=' +
                family.endpoint(group) +
                ':' +
                PORT +
                (withInterface ? '|interface=' + family.interface : ''),
        ),
        context,
    );
    transports.push(transport);
    transport.openDatagramChannel(null);
    return transport;
}

function bufferOf(text: string): UnsafeBuffer {
    const buffer = new UnsafeBuffer(new Uint8Array(text.length));
    for (let i = 0; i < text.length; i++) {
        buffer.putByte(i, text.charCodeAt(i));
    }
    return buffer;
}

async function receiveText(transport: TestTransport): Promise<string> {
    const buffer = new UnsafeBuffer(new Uint8Array(2048));
    await waitUntilTurns(() => null !== transport.receive(buffer), 'a datagram');
    let text = '';
    for (let i = 0; i < transport.receivedLength(); i++) {
        text += String.fromCharCode(buffer.getByte(i));
    }
    return text;
}

beforeEach(() => {
    transports = [];
    context = new MediaDriver.Context().errorHandler({ onError: () => {} }).conclude();
});

afterEach(() => {
    for (const transport of transports) {
        transport.close();
    }
    context.close();
});

const IPV6_SKIP = 'IPv6 multicast over the loopback interface does not work on this host';

describe('multicast transports on one port', () => {
    // Issue #64: the IPv6 rows below skip on a host without IPv6 multicast; CI sets REQUIRE_IPV6_MULTICAST=1 so that the
    // skip is a failure there (`scripts/multicast-probe.mjs` has the same rule).
    it.runIf('1' === process.env['REQUIRE_IPV6_MULTICAST'])(
        'ipv6MulticastIsAvailableWhenTheHostIsRequiredToHaveIt Regression',
        () => {
            expect(ipv6Works, 'REQUIRE_IPV6_MULTICAST=1 but ' + IPV6_SKIP).toBe(true);
            expect(ipv6LinkLocalWorks, 'REQUIRE_IPV6_MULTICAST=1 but ' + IPV6_SKIP).toBe(true);
        },
    );

    const cases: [Family, boolean][] = [
        [IPV4, true],
        [IPV6, ipv6Works],
        [IPV6_LINK_LOCAL, ipv6LinkLocalWorks],
    ];
    for (const [family, enabled] of cases) {
        describe.skipIf(!enabled)(family.name + (enabled ? '' : ' (' + IPV6_SKIP + ')'), () => {
            it('aDatagramToOneGroupIsNotSeenByTheTransportOfAnotherGroupOnTheSamePort Regression', async () => {
                const a = open(family, family.groupA);
                const b = open(family, family.groupB);

                a.sendTo(bufferOf('to b'), 0, 4, new InetSocketAddress(family.groupB, PORT));
                expect(await receiveText(b)).toBe('to b');
                a.sendTo(bufferOf('to a'), 0, 4, new InetSocketAddress(family.groupA, PORT));
                // the datagram to the group A was sent after the one to the group B: a is first to see "to a", if it saw
                // "to b" it is the first text it gets
                expect(await receiveText(a)).toBe('to a');
            });

            it('aTransportOfAGroupStillReceivesFromItsOwnGroupAndSendsToIt Regression', async () => {
                const a = open(family, family.groupA);
                const b = open(family, family.groupA);

                b.sendTo(bufferOf('hello'), 0, 5, new InetSocketAddress(family.groupA, PORT));

                expect(await receiveText(a)).toBe('hello');
                expect(await receiveText(b)).toBe('hello');
            });
        });
    }

    // A connect chooses the source address: IP_MULTICAST_IF must be set before it, as Java does, or the datagrams go out on
    // the interface of the channel with the address of the interface of the default route (spec D28).
    it('aConnectedSenderHasTheAddressOfItsInterfaceAsItsSource Regression', async () => {
        const receiver = open(IPV4, IPV4.groupA);
        const udpChannel = UdpChannel.parse('aeron:udp?endpoint=' + IPV4.groupA + ':' + PORT + '|interface=127.0.0.1');
        const sender = new TestTransport(udpChannel, context, udpChannel.remoteData());
        transports.push(sender);
        sender.openDatagramChannel(null);

        expect(sender.send(bufferOf('x'), 0, 1)).toBe(1);

        let source: InetSocketAddress | null = null;
        const buffer = new UnsafeBuffer(new Uint8Array(2048));
        await waitUntilTurns(() => null !== (source = receiver.receive(buffer)), 'a datagram');
        expect((source as unknown as InetSocketAddress).getAddress()!.getHostAddress()).toBe('127.0.0.1');
    });

    // The JDK does the same (Net.c: "workaround macOS bug where IP_ADD_MEMBERSHIP fails intermittently").
    it('aJoinThatFailsOnceWithENOMEMIsRepeatedOnMacOsOnly Regression', () => {
        const join = vi.spyOn(dgram.Socket.prototype, 'addMembership');
        try {
            join.mockImplementationOnce(() => {
                throw Object.assign(new Error('addMembership ENOMEM'), { code: 'ENOMEM' });
            });
            if ('darwin' === process.platform) {
                open(IPV4, IPV4.groupA);
                expect(join).toHaveBeenCalledTimes(2);
            } else {
                expect(() => open(IPV4, IPV4.groupA)).toThrow(/ENOMEM/);
                expect(join).toHaveBeenCalledTimes(1);
            }
        } finally {
            join.mockRestore();
        }
    });

    // only ENOMEM is the macOS bug: any other error, and a second ENOMEM, is the join's own
    it.each([
        ['EADDRNOTAVAIL', 1],
        ['ENOMEM', 'darwin' === process.platform ? 2 : 1],
    ] as const)('aJoinThatKeepsFailingWith%sIsThrownAfter%iCallsRegression', (code, calls) => {
        const join = vi.spyOn(dgram.Socket.prototype, 'addMembership');
        try {
            join.mockImplementation(() => {
                throw Object.assign(new Error('addMembership ' + code), { code });
            });
            expect(() => open(IPV4, IPV4.groupA)).toThrow(code);
            expect(join).toHaveBeenCalledTimes(calls);
        } finally {
            join.mockRestore();
        }
    });

    it.each([
        ['theTtlOfTheChannel', '|ttl=3', 0, [3]],
        ['theTtlOfTheContextWithoutOneOfTheChannel', '', 5, [5]],
        ['theTtlOfTheChannelBeforeTheOneOfTheContext', '|ttl=3', 5, [3]],
        ['noTtlWhereNeitherSetsOne', '', 0, []],
    ] as const)('theSendSocketGets %s Regression', (_name, param, contextTtl, expected) => {
        context.socketMulticastTtl(contextTtl);
        const ttl = vi.spyOn(dgram.Socket.prototype, 'setMulticastTTL');
        try {
            const udpChannel = UdpChannel.parse(
                'aeron:udp?endpoint=' + IPV4.groupA + ':' + PORT + '|interface=127.0.0.1' + param,
            );
            const transport = new TestTransport(udpChannel, context);
            transports.push(transport);
            transport.openDatagramChannel(null);
            expect(ttl.mock.calls.map((c) => c[0])).toEqual(expected);
        } finally {
            ttl.mockRestore();
        }
    });

    // Documented difference of D119: Java's wildcard-bound socket receives unicast to its port, a socket bound to the
    // group (Linux) does not.
    it.skipIf(!IS_LINUX)('aTransportBoundToItsGroupDoesNotReceiveUnicastToThePort Regression', async () => {
        const a = open(IPV4, IPV4.groupA);
        const unicast = dgram.createSocket('udp4');
        try {
            await new Promise<void>((resolve) => unicast.send('unicast', PORT, '127.0.0.1', () => resolve()));
            a.sendTo(bufferOf('group'), 0, 5, new InetSocketAddress(IPV4.groupA, PORT));
            // the unicast datagram was sent first and on the same loopback path: it would be the first text
            expect(await receiveText(a)).toBe('group');
        } finally {
            unicast.close();
        }
    });

    // The host of the receive bind, without a socket (so also on a host without IPv6): the private selector, called directly.
    describe('the host of the receive bind of an IPv6 channel', () => {
        type Selector = (c: UdpChannel, a: InetSocketAddress, i: string | undefined) => string | null;
        const bindHostOf = (endpoint: string, scope: string | undefined): string | null => {
            const channel = UdpChannel.parse('aeron:udp?endpoint=' + endpoint + ':' + PORT);
            const select = (UdpChannelTransport as unknown as { multicastBindHost: Selector }).multicastBindHost;
            return select(channel, channel.remoteData(), scope);
        };

        it.skipIf(IS_LINUX)('isTheWildcardAsInJavaWhereTheKernelFiltersByMembership Regression', () => {
            expect(bindHostOf(IPV4.groupA, undefined)).toBeNull();
            expect(bindHostOf('[ff05::11:87]', '::%lo')).toBeNull();
            expect(bindHostOf('[ff02::11:87]', '::%lo')).toBeNull();
        });

        it.skipIf(!IS_LINUX)('isTheSiteScopeGroupWithoutAScope Regression', () => {
            expect(bindHostOf('[ff05::11:87]', '::%lo')).toBe('ff05:0:0:0:0:0:11:87');
            expect(bindHostOf('[ff0e::11:87]', undefined)).toBe('ff0e:0:0:0:0:0:11:87');
        });

        it.skipIf(!IS_LINUX)('isTheLinkLocalGroupWithTheScopeOfTheInterface Regression', () => {
            expect(bindHostOf('[ff02::11:87]', '::%lo')).toBe('ff02:0:0:0:0:0:11:87%lo');
            expect(bindHostOf('[ff01::11:87]', '::%lo')).toBe('ff01:0:0:0:0:0:11:87%lo');
        });

        it.skipIf(!IS_LINUX)('isTheWildcardForALinkLocalGroupWithoutAnInterface Regression', () => {
            expect(bindHostOf('[ff02::11:87]', undefined)).toBeNull();
        });
    });
    // Issue #61: a multicast channel always has an interface (`UdpChannel.parse` resolves one, D134 withdrawn), and the
    // transport resolves it once, so that the receive bind, the join and the send use the same one.
    describe('a link-local group of a channel without an interface', () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('resolvesTheMulticastInterfaceOncePerTransport Regression', () => {
            // IPv4 group: the bind, the join and the send of an open all ask for the interface of the channel
            const channel = UdpChannel.parse('aeron:udp?endpoint=' + IPV4.groupA + ':' + PORT);
            const lookup = vi.spyOn(channel, 'localInterface');
            const transport = new TestTransport(channel, context);
            transports.push(transport);

            transport.openDatagramChannel(null);
            const privateOf = transport as unknown as { multicastInterface(): string | undefined };
            privateOf.multicastInterface();

            expect(lookup).toHaveBeenCalledTimes(1);
        });

        it('doesNotSeeTheDatagramsOfAnotherGroupOnThePort Regression', async () => {
            if (!ipv6WorksOverDefaultInterface) {
                if ('1' === process.env['REQUIRE_IPV6_MULTICAST']) {
                    throw new Error(
                        'REQUIRE_IPV6_MULTICAST=1 but IPv6 multicast does not work over the default interface ' +
                            String(defaultInterfaceName),
                    );
                }
                return;
            }
            const a = open(IPV6_LINK_LOCAL, IPV6_LINK_LOCAL.groupA, false);
            const b = open(IPV6_LINK_LOCAL, IPV6_LINK_LOCAL.groupB, false);

            a.sendTo(bufferOf('to b'), 0, 4, new InetSocketAddress(IPV6_LINK_LOCAL.groupB, PORT));
            expect(await receiveText(b)).toBe('to b');
            a.sendTo(bufferOf('to a'), 0, 4, new InetSocketAddress(IPV6_LINK_LOCAL.groupA, PORT));
            expect(await receiveText(a)).toBe('to a');
        });
    });
});
