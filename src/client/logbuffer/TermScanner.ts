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
 *
 * Modified: ported to TypeScript for aeron-transport-ts.
 */
// Port of io/aeron/logbuffer/TermScanner.java @ 1.53.3
import { BitUtil } from '../../agrona/BitUtil.js';
import type { UnsafeBuffer } from '../../agrona/concurrent/UnsafeBuffer.js';
import { DataHeaderFlyweight } from '../protocol/DataHeaderFlyweight.js';
import { FrameDescriptor } from './FrameDescriptor.js';

const { FRAME_ALIGNMENT, frameLengthVolatile, isPaddingFrame } = FrameDescriptor;
const { HEADER_LENGTH } = DataHeaderFlyweight;
const { align } = BitUtil;

/** A packed outcome is `padding * AVAILABLE_RANGE + available + AVAILABLE_BIAS` (spec D13). */
const AVAILABLE_RANGE = 2 ** 22;
const AVAILABLE_BIAS = 2 ** 21;
const MAX_PADDING = 2 ** 30;

/** What {@link TermScanner.scanForAvailability} packs; one per thread, as the module is. */
const scratch = new Int32Array(2);

/**
 * Scans a term buffer for an availability range of message fragments.
 * <p>
 * This can be used to concurrently read a term buffer which is being appended to.
 */
export class TermScanner {
    private constructor() {}

    /**
     * Scan the term buffer for availability of new message fragments from a given offset up to a maxLength of bytes.
     *
     * @param termBuffer to be scanned for new message fragments.
     * @param offset     at which the scan should begin.
     * @param maxLength  in bytes of how much should be scanned.
     * @return resulting status of the scan which packs the available bytes and padding into a long. The available bytes
     * can be negative which indicates that there was data to send.
     */
    public static scanForAvailability(termBuffer: UnsafeBuffer, offset: number, maxLength: number): number {
        TermScanner.scanForAvailabilityInto(termBuffer, offset, maxLength, scratch);

        return TermScanner.pack(scratch[1] as number, scratch[0] as number);
    }

    /**
     * Port-only (spec D13): {@link scanForAvailability} with its two values in an array and no return value, for the
     * sender. A packed outcome with a padding of 512 bytes or more is above 2^31, so that the returned {@code number} is a
     * heap number of 16 bytes wherever V8 does not inline the method.
     *
     * @param termBuffer to be scanned for new message fragments.
     * @param offset     at which the scan should begin.
     * @param maxLength  in bytes of how much should be scanned.
     * @param out        takes the available bytes at 0, negative as above, and the padding at 1 (-1 where available is
     * negative).
     */
    public static scanForAvailabilityInto(
        termBuffer: UnsafeBuffer,
        offset: number,
        maxLength: number,
        out: Int32Array,
    ): void {
        const limit = Math.min(maxLength, termBuffer.capacity() - offset);
        let available = 0;
        let padding = 0;

        do {
            const termOffset = offset + available;
            const frameLength = frameLengthVolatile(termBuffer, termOffset);
            if (frameLength <= 0) {
                break;
            }

            let alignedFrameLength = align(frameLength, FRAME_ALIGNMENT);
            if (isPaddingFrame(termBuffer, termOffset)) {
                padding = alignedFrameLength - HEADER_LENGTH;
                alignedFrameLength = HEADER_LENGTH;
            }

            available += alignedFrameLength;

            if (available > limit) {
                available = alignedFrameLength === available ? -available : available - alignedFrameLength;
                padding = 0;
                break;
            }
        } while (0 === padding && available < limit);

        out[0] = available;
        out[1] = available < 0 ? -1 : padding;
    }

    /**
     * Pack the values for available and padding into a long for returning on the stack.
     *
     * @param padding   value to be packed.
     * @param available value to be packed.
     * @return a long with both ints packed into it.
     */
    public static pack(padding: number, available: number): number {
        if (
            !Number.isInteger(padding) ||
            padding < -MAX_PADDING ||
            padding > MAX_PADDING ||
            !Number.isInteger(available) ||
            available < -AVAILABLE_BIAS ||
            available >= AVAILABLE_BIAS
        ) {
            throw new RangeError(`cannot pack padding=${padding} available=${available}`);
        }

        return (available < 0 ? -1 : padding) * AVAILABLE_RANGE + available + AVAILABLE_BIAS;
    }

    /**
     * The number of bytes that are available to be read after a scan.
     *
     * @param result into which the padding value has been packed.
     * @return the count of bytes that are available to be read.
     */
    public static available(result: number): number {
        return result - Math.floor(result / AVAILABLE_RANGE) * AVAILABLE_RANGE - AVAILABLE_BIAS;
    }

    /**
     * The count of bytes that should be added for padding to the position on top of what is available.
     *
     * @param result into which the padding value has been packed.
     * @return the count of bytes that should be added for padding to the position on top of what is available.
     */
    public static padding(result: number): number {
        return Math.floor(result / AVAILABLE_RANGE);
    }
}
