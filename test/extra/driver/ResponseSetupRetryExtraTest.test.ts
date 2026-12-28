// Port-only (spec D55): the conductor drops a response setup when the receiver queue is full, and relies on the image
// of the responding side to send the frame again. Two drivers over real UDP show that it does.
import { describe, expect, it, vi } from 'vitest';
import { DriverConductor } from '../../../src/driver/DriverConductor.js';
import { freeUdpPort } from '../../support/Udp.js';
import { systemTests } from '../../support/SystemTests.js';

describe('a response setup that is dropped', () => {
    it('is sent again by the image and the response subscription connects', async () => {
        const tests = systemTests('responseSetupRetry');
        const server = tests.launch().aeron;
        const client = tests.launch().aeron;
        const request = 'aeron:udp?endpoint=127.0.0.1:' + freeUdpPort();
        const response = 'aeron:udp?control-mode=response|control=127.0.0.1:' + freeUdpPort();

        const original = DriverConductor.prototype.responseSetup;
        let received = 0;
        const spy = vi.spyOn(DriverConductor.prototype, 'responseSetup').mockImplementation(function (
            this: DriverConductor,
            correlationId: number,
            sessionId: number,
        ): void {
            if (0 === received++) {
                // the receiver queue has no slot for this one frame
                vi.spyOn(this, 'receiverQueueHasRoom').mockReturnValueOnce(false);
            }
            original.call(this, correlationId, sessionId);
        });

        try {
            const requests = server.addSubscription(request, 10000)!;
            const responses = client.addSubscription(response, 10001)!;
            const publication = client.addPublication(
                request + '|response-correlation-id=' + responses.registrationId(),
                10000,
            )!;
            await tests.awaitConnected(requests);
            await tests.awaitConnected(publication);

            const image = requests.imageAtIndex(0);
            const answers = server.addPublication(
                response + '|response-correlation-id=' + image.correlationId(),
                10001,
            )!;
            await tests.awaitConnected(responses);
            await tests.awaitConnected(answers);

            expect(received).toBeGreaterThanOrEqual(2);
            expect(tests.errors()).toEqual([]);
        } finally {
            spy.mockRestore();
        }
    });
});
