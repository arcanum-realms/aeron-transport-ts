// Port of aeron-samples/src/main/java/io/aeron/response/ResponseClient.java @ 1.53.3 (test support).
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
import { ChannelUriStringBuilder } from '../../src/client/ChannelUriStringBuilder.js';
import type { Aeron } from '../../src/client/Aeron.js';
import type { ExclusivePublication } from '../../src/client/ExclusivePublication.js';
import type { FragmentHandler } from '../../src/client/logbuffer/FragmentHandler.js';
import type { Subscription } from '../../src/client/Subscription.js';
import type { DirectBuffer } from '../../src/agrona/DirectBuffer.js';

/** Sample client to be used with the response server. */
export class ResponseClient {
    private readonly requestUriBuilder: ChannelUriStringBuilder;
    private readonly responseUriBuilder: ChannelUriStringBuilder;
    private _publication: ExclusivePublication | null = null;
    private _subscription: Subscription | null = null;

    private readonly aeron: Aeron;
    private readonly handler: FragmentHandler;
    private readonly requestStreamId: number;
    private readonly responseStreamId: number;

    public constructor(
        aeron: Aeron,
        handler: FragmentHandler,
        requestEndpoint: string,
        requestStreamId: number,
        responseControl: string,
        responseStreamId: number,
        requestChannel: string | null = null,
        responseChannel: string | null = null,
    ) {
        this.aeron = aeron;
        this.handler = handler;
        this.requestStreamId = requestStreamId;
        this.responseStreamId = responseStreamId;

        this.requestUriBuilder = new ChannelUriStringBuilder(requestChannel ?? undefined)
            .media('udp')
            .endpoint(requestEndpoint);
        this.responseUriBuilder = new ChannelUriStringBuilder(responseChannel ?? undefined)
            .media('udp')
            .controlMode('response')
            .controlEndpoint(responseControl);
    }

    public doWork(): number {
        let workCount = 0;

        if (null === this._subscription) {
            this._subscription = this.aeron.addSubscription(this.responseUriBuilder.build(), this.responseStreamId);
        }

        if (null === this._publication && null !== this._subscription) {
            this._publication = this.aeron.addExclusivePublication(
                this.requestUriBuilder.responseCorrelationId(this._subscription.registrationId()).build(),
                this.requestStreamId,
            );

            workCount++;
        }

        if (null !== this._subscription) {
            workCount += this._subscription.poll(this.handler, 10);
        }

        return workCount;
    }

    public close(): void {
        this._publication?.revokeOnClose();
        this._publication?.close();
        this._subscription?.close();
    }

    public isConnected(): boolean {
        return (
            null !== this._subscription &&
            this._subscription.isConnected() &&
            null !== this._publication &&
            this._publication.isConnected()
        );
    }

    public offer(message: DirectBuffer): number {
        return (this._publication as ExclusivePublication).offer(message);
    }

    public subscription(): Subscription {
        return this._subscription as Subscription;
    }

    public publication(): ExclusivePublication {
        return this._publication as ExclusivePublication;
    }

    public toString(): string {
        return (
            'ResponseClient{publication.isConnected=' +
            this._publication?.isConnected() +
            ', subscription.isConnected=' +
            this._subscription?.isConnected() +
            '}'
        );
    }
}
