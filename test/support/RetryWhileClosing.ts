// An add on a channel whose last publication or subscription has just been closed: the driver refuses it with "found in
// CLOSING state, please retry" (error code RESOURCE_TEMPORARILY_UNAVAILABLE) until the agent has closed the endpoint,
// and Aeron's contract is that the caller repeats it.
import { ErrorCode } from '../../src/client/ErrorCode.js';
import { RegistrationException } from '../../src/client/exceptions/RegistrationException.js';

/** Whether the error is the refusal that the caller is to repeat. */
export function isChannelClosing(e: unknown): boolean {
    return e instanceof RegistrationException && e.errorCode() === ErrorCode.RESOURCE_TEMPORARILY_UNAVAILABLE;
}

/**
 * `add`, repeated while the channel is closing; any other error is thrown.
 *
 * @param drive runs the test until the condition holds, and fails at its deadline.
 */
export async function retryWhileClosing<T>(
    add: () => T,
    drive: (condition: () => boolean) => Promise<void>,
): Promise<T> {
    let result: T | undefined;
    await drive(() => {
        try {
            result = add();
            return true;
        } catch (e) {
            if (isChannelClosing(e)) {
                return false;
            }
            throw e;
        }
    });
    return result as T;
}
