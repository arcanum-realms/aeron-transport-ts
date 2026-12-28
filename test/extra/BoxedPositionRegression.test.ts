// Port-only: at a position and a time above 2^31, with V8's inlining budget at 0 (a file of its own: the flag stays set),
// an offer costs the returned position and no second heap number, whatever V8 inlines.
import v8 from 'node:v8';
import { describe, expect, it } from 'vitest';
import { UnsafeBuffer } from '../../src/agrona/concurrent/UnsafeBuffer.js';
import { DirectBufferVector } from '../../src/client/DirectBufferVector.js';
import { expectNoAllocation } from '../support/Allocation.js';
import { ClientRig } from '../support/ClientRig.js';

v8.setFlagsFromString('--max-inlined-bytecode-size-cumulative=0');

const buffer = new UnsafeBuffer(new Uint8Array(100));
const vectors = [new DirectBufferVector(buffer, 0, 30), new DirectBufferVector(buffer, 30, 70)];

describe('BoxedPositionRegression', () => {
    it.each([
        ['offer', (r: ClientRig) => r.publication.offer(buffer, 0, 64)],
        ['offerTwoBuffers', (r: ClientRig) => r.publication.offerTwoBuffers(buffer, 0, 32, buffer, 32, 32)],
        ['offerVectored', (r: ClientRig) => r.publication.offerVectored(vectors)],
    ] as const)('%sCostsOnlyTheReturnedPosition', async (_name, offer) => {
        const rig = new ClientRig({ termCount: 2 ** 20 });
        let position = 0;
        await expectNoAllocation(
            (n) => {
                for (let i = 0; i < n; i++) {
                    position = offer(rig);
                }
            },
            300_000,
            1,
        );
        expect(position).not.toBe(0);
    });
});
