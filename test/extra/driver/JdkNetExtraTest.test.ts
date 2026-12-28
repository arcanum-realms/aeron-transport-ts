// Port-only (spec D140): what `raiseSndbufToLargestDatagram` sets, on a fake socket and a stubbed platform.
import type { Socket } from 'node:dgram';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { raiseSndbufToLargestDatagram } from '../../../src/driver/jdkNet.js';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

/** The sizes set on a socket that has a send buffer of `size` bytes, on the platform `name`. */
function raised(name: NodeJS.Platform, size: number, isIPv6: boolean): number[] {
    Object.defineProperty(process, 'platform', { ...platform, value: name });
    const set = vi.fn<(bytes: number) => void>();
    raiseSndbufToLargestDatagram(
        { getSendBufferSize: () => size, setSendBufferSize: set } as unknown as Socket,
        isIPv6,
    );
    return set.mock.calls.map((c) => c[0]);
}

describe('JdkNetExtraTest', () => {
    afterEach(() => {
        Object.defineProperty(process, 'platform', platform);
    });

    it('aSmallSendBufferIsRaisedToTheLargestPayloadOfItsFamilyOnMacOsRegression', () => {
        expect(raised('darwin', 9216, false)).toEqual([65507]);
        expect(raised('darwin', 9216, true)).toEqual([65527]);
        expect(raised('darwin', 65507, true)).toEqual([65527]);
    });

    it('aSendBufferThatIsNotSmallerIsNotSetRegression', () => {
        expect(raised('darwin', 65507, false)).toEqual([]);
        expect(raised('darwin', 65527, true)).toEqual([]);
        expect(raised('darwin', 1 << 20, false)).toEqual([]);
    });

    it('nothingIsSetOffMacOs', () => {
        expect(raised('linux', 9216, false)).toEqual([]);
    });
});
