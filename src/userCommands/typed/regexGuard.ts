import vm from 'node:vm';
import { LIMITS } from './program';

/**
 * Runs user regexes with a time limit. Only the constant scripts below run in `vm`; user text is passed
 * in as data and never as code.
 */
const sandbox: { re?: RegExp | RegExp[]; text?: string; limit?: number } = vm.createContext(
    {},
) as any;
const execScript = new vm.Script('re.exec(text)');
const firstScript = new vm.Script(`(() => {
    for (let i = 0; i < re.length; i++) {
        const match = re[i].exec(text);
        if (match) return { index: i, match };
    }
})()`);
const splitScript = new vm.Script('text.split(re, limit)');

export class RegexTimeoutError extends Error {
    public name = 'RegexTimeoutError';

    constructor() {
        super(`This regex took longer than ${LIMITS.regexMs} ms`);
    }
}

function run<T>(script: vm.Script, re: RegExp | RegExp[], text: string, limit?: number): T {
    sandbox.re = re;
    sandbox.text = text;
    sandbox.limit = limit;
    try {
        return script.runInContext(sandbox as vm.Context, { timeout: LIMITS.regexMs });
    } catch (err: any) {
        if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
            throw new RegexTimeoutError();
        }
        throw err;
    } finally {
        sandbox.re = undefined;
        sandbox.text = undefined;
    }
}

export function safeExec(re: RegExp, text: string): RegExpExecArray | null {
    return run(execScript, re, text);
}

export function safeSplit(re: RegExp, text: string, limit: number): Array<string | undefined> {
    return run(splitScript, re, text, limit);
}

/**
 * Finds the first regex that matches. Starting a time limit is slow compared to a normal match, so all
 * regexes share one. Throws if it runs out, and the caller can then try them one at a time.
 */
export function safeExecFirst(
    regexes: RegExp[],
    text: string,
): { index: number; match: RegExpExecArray } | undefined {
    return regexes.length ? run(firstScript, regexes, text) : undefined;
}
