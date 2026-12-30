// Port-only: which strategies get the state array of `onIdleState`, and that `onIdle` and `onIdleState` agree.
import { describe, expect, it } from 'vitest';
import type { FlowControl } from '../../../src/driver/FlowControl.js';
import { IDLE_SENDER_LIMIT, idleStateFlowControl } from '../../../src/driver/IdleStateFlowControl.js';
import { MaxMulticastFlowControl } from '../../../src/driver/MaxMulticastFlowControl.js';
import { MinMulticastFlowControl } from '../../../src/driver/MinMulticastFlowControl.js';
import { PreferredMulticastFlowControl } from '../../../src/driver/PreferredMulticastFlowControl.js';
import { TaggedMulticastFlowControl } from '../../../src/driver/TaggedMulticastFlowControl.js';
import { UnicastFlowControl } from '../../../src/driver/UnicastFlowControl.js';
import { SenderRig } from '../../support/SenderRig.js';

class Overriding extends MinMulticastFlowControl {
    public override onIdle(): number {
        return 7;
    }
}

/** A strategy of a user: every method of `from`, as own properties of a plain object, and no `onIdleState`. */
function methodsOf(from: UnicastFlowControl): FlowControl {
    const out: Record<string, unknown> = {};
    for (const name of Object.getOwnPropertyNames(UnicastFlowControl.prototype)) {
        if ('constructor' !== name && 'onIdleState' !== name) {
            out[name] = (from[name as keyof UnicastFlowControl] as (...args: unknown[]) => unknown).bind(from);
        }
    }
    return out as unknown as FlowControl;
}

describe('IdleStateFlowControlExtraTest', () => {
    it.each([
        new UnicastFlowControl(),
        new MaxMulticastFlowControl(),
        new MinMulticastFlowControl(),
        new TaggedMulticastFlowControl(),
        new PreferredMulticastFlowControl(),
    ])('aStrategyOfTheDriverGetsTheStateArray %#', (flowControl) => {
        expect(idleStateFlowControl(flowControl)).toBe(flowControl);
        const limit = 2 ** 40 + 64;
        const state = Float64Array.of(2 ** 45, limit, limit - 64);
        flowControl.onIdleState(state, false);
        expect(state[IDLE_SENDER_LIMIT]).toBe(limit);
        expect(flowControl.onIdle(2 ** 45, limit, limit - 64, false)).toBe(limit);
    });

    // through a publication: what the sender calls in an idle cycle, with Java's arguments, and what it does with the result
    const calls: number[][] = [];
    const record = (timeNs: number, senderLimit: number, senderPosition: number, isEos: boolean): number => {
        calls.push([timeNs, senderLimit, senderPosition, Number(isEos)]);
        return senderLimit + 32;
    };
    class OverridingUnicast extends UnicastFlowControl {
        public override onIdle(timeNs: number, senderLimit: number, senderPosition: number, isEos: boolean): number {
            return record(timeNs, senderLimit, senderPosition, isEos);
        }
    }
    const custom = new UnicastFlowControl();

    it.each([
        ['aCustomFlowControl', { ...methodsOf(custom), onIdle: record } as FlowControl],
        ['aSubclassThatOverridesOnlyOnIdle', new OverridingUnicast()],
    ] as const)('%sIsCalledThroughOnIdleByThePublication', (_name, flowControl) => {
        calls.length = 0;
        const rig = new SenderRig({ publicationFlowControl: flowControl });
        try {
            rig.clock.update(5);
            rig.sender.doWork();
            const limit = rig.senderLimit.get();
            rig.sender.doWork();

            expect(calls.at(-1)).toEqual([5, limit, 0, 0]);
            expect(rig.senderLimit.get()).toBe(limit + 32);
            expect(rig.errors).toEqual([]);
        } finally {
            rig.close();
        }
    });

    it('onIdleOfAUserSeesTheEndOfTheStreamRegression', () => {
        calls.length = 0;
        const rig = new SenderRig({ publicationFlowControl: { ...methodsOf(custom), onIdle: record } as FlowControl });
        try {
            rig.sender.doWork();
            expect(calls.at(-1)![3]).toBe(0);
            // the last reference is gone with everything sent: the publication is at the end of its stream
            rig.publication.decRef();
            rig.sender.doWork();

            expect(calls.at(-1)![3]).toBe(1);
            expect(rig.errors).toEqual([]);
        } finally {
            rig.close();
        }
    });

    it('aStrategyOfAUserAndASubclassThatOverridesOnIdleKeepOnIdle', () => {
        expect(idleStateFlowControl({ onIdle: () => 1 } as unknown as FlowControl)).toBeNull();
        expect(idleStateFlowControl(new Overriding())).toBeNull();
        const patched = new UnicastFlowControl();
        patched.onIdle = () => 3;
        expect(idleStateFlowControl(patched)).toBeNull();
    });
});
