import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const HELPER = new URL('../../support/inliningOff.ts', import.meta.url).href;

describe('InliningOff', () => {
    // V8 ignores %OptimizeFunctionOnNextCall while its own background compile of the function is under way. On a loaded host
    // that compile outlasted every run of the check, which then could not tell whether inlining was off.
    it('tellsThatInliningIsOffWhenTheBackgroundCompilerIsSlowRegression', () => {
        const out = execFileSync(
            process.execPath,
            [
                '--no-warnings',
                '--concurrent-recompilation-delay=200',
                '--input-type=module',
                '-e',
                `const { turnInliningOff } = await import(${JSON.stringify(HELPER)}); turnInliningOff(); console.log('off');`,
            ],
            { encoding: 'utf8' },
        );
        expect(out.trim()).toBe('off');
    });
});
