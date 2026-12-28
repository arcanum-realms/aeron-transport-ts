// Port of aeron-samples/src/main/java/io/aeron/response/ResponseServer.java @ 1.53.3 (test support).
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
import { CommonContext } from '../../src/client/CommonContext.js';
import { ControlledFragmentAssembler } from '../../src/client/ControlledFragmentAssembler.js';
import { Action } from '../../src/client/logbuffer/ControlledFragmentHandler.js';
import type { Aeron } from '../../src/client/Aeron.js';
import type { ExclusivePublication } from '../../src/client/ExclusivePublication.js';
import type { Image } from '../../src/client/Image.js';
import type { Header } from '../../src/client/logbuffer/Header.js';
import type { Publication } from '../../src/client/Publication.js';
import type { Subscription } from '../../src/client/Subscription.js';
import type { DirectBuffer } from '../../src/agrona/DirectBuffer.js';

/** Callback from the response server onto a session. */
export interface ResponseHandler {
    onMessage(
        buffer: DirectBuffer,
        offset: number,
        length: number,
        header: Header,
        responsePublication: Publication,
    ): boolean;
}

interface ResponseSession {
    readonly publication: Publication;
    readonly handler: ResponseHandler;
}

/** A basic sample response server: one response publication per request image. */
export class ResponseServer {
    private readonly clientToPublicationMap = new Map<number, ResponseSession>();
    private readonly availableImages: Image[] = [];
    private readonly unavailableImages: Image[] = [];
    private readonly requestUriBuilder: ChannelUriStringBuilder;
    private readonly responseUriBuilder: ChannelUriStringBuilder;
    private readonly requestAssembler = new ControlledFragmentAssembler({
        onFragment: (buffer: DirectBuffer, offset: number, length: number, header: Header) =>
            this.onControlledRequestMessage(buffer, offset, length, header),
    });
    private _usePrototype = true;
    private serverSubscription: Subscription | null = null;
    private prototypeResponsePublication: ExclusivePublication | null = null;

    private readonly aeron: Aeron;
    private readonly handlerFactory: (image: Image) => ResponseHandler;
    private readonly requestStreamId: number;
    private readonly responseStreamId: number;

    public constructor(
        aeron: Aeron,
        handlerFactory: (image: Image) => ResponseHandler,
        requestEndpoint: string,
        requestStreamId: number,
        responseControl: string,
        responseStreamId: number,
        requestChannel: string | null = null,
        responseChannel: string | null = null,
    ) {
        this.aeron = aeron;
        this.handlerFactory = handlerFactory;
        this.requestStreamId = requestStreamId;
        this.responseStreamId = responseStreamId;

        this.requestUriBuilder = new ChannelUriStringBuilder(requestChannel ?? undefined)
            .media('udp')
            .endpoint(requestEndpoint)
            .responseEndpoint(responseControl);
        this.responseUriBuilder = new ChannelUriStringBuilder(responseChannel ?? undefined)
            .media('udp')
            .controlMode('response')
            .controlEndpoint(responseControl);
    }

    public usePrototype(usePrototype: boolean): void {
        this._usePrototype = usePrototype;
    }

    public doWork(): number {
        let workCount = 0;

        if (null === this.serverSubscription) {
            this.serverSubscription = this.aeron.addSubscription(
                this.requestUriBuilder.build(),
                this.requestStreamId,
                { onAvailableImage: (image: Image) => void this.availableImages.push(image) },
                { onUnavailableImage: (image: Image) => void this.unavailableImages.push(image) },
            );

            if (this._usePrototype) {
                this.prototypeResponsePublication = this.aeron.addExclusivePublication(
                    this.responseUriBuilder.responseCorrelationId(CommonContext.PROTOTYPE_CORRELATION_ID).build(),
                    this.responseStreamId,
                );
            }

            workCount++;
        }

        let image: Image | undefined;
        while (undefined !== (image = this.availableImages.shift())) {
            workCount++;
            this.getOrCreateSession(image);
        }

        while (undefined !== (image = this.unavailableImages.shift())) {
            workCount++;
            this.removeSession(image);
        }

        workCount += (this.serverSubscription as Subscription).controlledPoll(this.requestAssembler, 1);

        return workCount;
    }

    public sessionCount(): number {
        return this.clientToPublicationMap.size;
    }

    public close(): void {
        this.serverSubscription?.close();
        this.prototypeResponsePublication?.close();
        for (const session of this.clientToPublicationMap.values()) {
            session.publication.close();
        }
    }

    private onControlledRequestMessage(buffer: DirectBuffer, offset: number, length: number, header: Header): Action {
        const session = this.getOrCreateSession(header.context() as Image);
        const processed = session.handler.onMessage(buffer, offset, length, header, session.publication);

        return processed ? Action.CONTINUE : Action.ABORT;
    }

    private getOrCreateSession(image: Image): ResponseSession {
        let session = this.clientToPublicationMap.get(image.correlationId());

        if (undefined === session) {
            const publication = this.aeron.addPublication(
                this.responseUriBuilder.responseCorrelationId(image.correlationId()).build(),
                this.responseStreamId,
            ) as Publication;

            session = { publication, handler: this.handlerFactory(image) };
            this.clientToPublicationMap.set(image.correlationId(), session);
        }

        return session;
    }

    private removeSession(image: Image): void {
        this.requestAssembler.freeSessionBuffer(image.sessionId());
        const session = this.clientToPublicationMap.get(image.correlationId());
        this.clientToPublicationMap.delete(image.correlationId());
        session?.publication.close();
    }
}
