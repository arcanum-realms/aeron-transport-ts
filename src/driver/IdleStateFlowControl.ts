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
// Port-only (spec D141), no Java counterpart
import type { FlowControl } from './FlowControl.js';

/** The slots of the state of {@link IdleStateFlowControl.onIdleState}. */
export const IDLE_TIME_NS = 0;
export const IDLE_SENDER_LIMIT = 1;
export const IDLE_SENDER_POSITION = 2;
export const IDLE_STATE_LENGTH = 3;

/**
 * What the flow controls of the driver have beside {@link FlowControl.onIdle}: the same method with its numbers in an
 * array of doubles, the new limit left in {@link IDLE_SENDER_LIMIT}. A position or a time that is passed to or returned
 * from a call that V8 does not inline is a heap number; one in a `Float64Array` never is.
 */
export interface IdleStateFlowControl extends FlowControl {
    onIdleState(state: Float64Array, isEos: boolean): void;
}

/**
 * The flow control as an {@link IdleStateFlowControl}, or null when `onIdle` has to be called: a strategy of a user has
 * `onIdle` only, and a subclass of a strategy of the driver may override `onIdle` alone, which must then be what runs.
 * So the definition nearest to the object decides.
 */
export function idleStateFlowControl(flowControl: FlowControl): IdleStateFlowControl | null {
    for (let o: object | null = flowControl; null !== o; o = Object.getPrototypeOf(o) as object | null) {
        if (Object.hasOwn(o, 'onIdleState')) {
            return flowControl as IdleStateFlowControl;
        }
        if (Object.hasOwn(o, 'onIdle')) {
            return null;
        }
    }

    return null;
}
