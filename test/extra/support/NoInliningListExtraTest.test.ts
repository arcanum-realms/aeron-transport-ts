// Port-only (spec D127): every allocation test runs in the vitest project `no-inlining`, or says why not.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NO_INLINING_TESTS, NOT_IN_NO_INLINING } from '../../../vitest.config.js';

/** The test files that import the allocation helper, or are named as allocation tests. */
function allocationTests(): string[] {
    return readdirSync('test', { recursive: true, encoding: 'utf8' })
        .map((file) => 'test/' + file.replaceAll('\\', '/'))
        .filter((file) => file.endsWith('.test.ts') && !file.startsWith('test/scripts/fixtures/'))
        .filter(
            (file) =>
                file.slice(file.lastIndexOf('/') + 1).includes('Allocation') ||
                /from '[^']*support\/Allocation(\.js)?'/.test(readFileSync(file, 'utf8')),
        );
}

describe('NoInliningListExtraTest', () => {
    it('everyAllocationTestIsInTheListOrHasAReason', () => {
        const found = allocationTests();
        const excused = Object.keys(NOT_IN_NO_INLINING);

        expect(found.length).toBeGreaterThan(NO_INLINING_TESTS.length);
        expect(found.filter((file) => !NO_INLINING_TESTS.includes(file) && !excused.includes(file))).toEqual([]);
    });

    it('theListsNameFilesThatExistAndNoFileIsInBoth', () => {
        const excused = Object.keys(NOT_IN_NO_INLINING);

        expect([...NO_INLINING_TESTS, ...excused].filter((file) => !existsSync(file))).toEqual([]);
        expect(excused.filter((file) => NO_INLINING_TESTS.includes(file))).toEqual([]);
        expect(Object.values(NOT_IN_NO_INLINING).filter((reason) => reason.length < 10)).toEqual([]);
    });
});
