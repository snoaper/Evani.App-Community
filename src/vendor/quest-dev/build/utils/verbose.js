/**
 * Global verbose flag for debug output
 */
let _verbose = false;
export function setVerbose(v) {
    _verbose = v;
}
export function verbose(...args) {
    if (_verbose) {
        console.log('[verbose]', ...args);
    }
}
//# sourceMappingURL=verbose.js.map