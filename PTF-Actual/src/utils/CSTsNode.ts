/**
 * ts-node, registered once per process to load the project's TypeScript (step definitions, page objects).
 *
 * Registering it a second time makes Node compile each file twice (the second time from the first one's output):
 * its source map then points to that output, not the .ts file, so error stack lines and debugger breakpoints are
 * off by the lines TypeScript adds (decorator helpers…). A registration that is already there (ours, `-r
 * ts-node/register` of a parallel worker, the project's own) is kept.
 */
const REGISTER_INSTANCE = Symbol.for('ts-node.register.instance');

export function isTsNodeRegistered(): boolean {
    return !!(process as any)[REGISTER_INSTANCE];
}

/** Register ts-node unless it already is; false when ts-node is not installed. */
export function registerTsNodeOnce(): boolean {
    if (isTsNodeRegistered()) return true;
    try {
        require('ts-node').register({
            transpileOnly: true,
            compilerOptions: {
                module: 'commonjs',
                target: 'ES2020',
                esModuleInterop: true,
                skipLibCheck: true,
                experimentalDecorators: true,
                emitDecoratorMetadata: true,
            },
        });
        return true;
    } catch {
        return false;
    }
}
