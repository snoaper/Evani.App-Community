/**
 * Shell command execution utilities
 */
export interface ExecResult {
    stdout: string;
    stderr: string;
    code: number;
}
/**
 * Execute a shell command and return a promise with stdout
 */
export declare function execCommand(command: string, args?: string[]): Promise<string>;
/**
 * Execute a shell command with stdout/stderr streamed to the console in real time.
 * Returns the exit code.
 */
export declare function execCommandStreaming(command: string, args?: string[]): Promise<number>;
export interface ExecOptions {
    /** Extra environment variables, merged over process.env. */
    env?: NodeJS.ProcessEnv;
    /** Called with each stderr chunk as it arrives, for progress parsing. */
    onStderr?: (chunk: string) => void;
}
/**
 * Execute a shell command and return full result (doesn't throw on non-zero exit).
 * `opts.onStderr` streams stderr chunks live, so a caller can parse progress
 * without reaching for spawn() itself (and without losing the injection seam).
 */
export declare function execCommandFull(command: string, args?: string[], opts?: ExecOptions): Promise<ExecResult>;
//# sourceMappingURL=exec.d.ts.map