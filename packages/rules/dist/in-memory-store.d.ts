import type { Run, RunStore } from "./index.js";
export declare function inMemoryRunStore(): RunStore & {
    runs: Map<string, Run>;
};
