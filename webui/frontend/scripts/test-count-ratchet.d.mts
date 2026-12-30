// Types for scripts/test-count-ratchet.mjs, which is plain ESM outside `src`
// and therefore invisible to `tsc --noEmit`. Only the surface the suite drives
// is declared; the shapes are the reporter interface's, narrowed to what this
// gate reads off a run.
export declare const VERDICT_PREFIX: string

/** A test module as vitest hands it to `onTestRunEnd`: a node over its cases. */
export interface CollectedTestModule {
  children: { allTests(): Iterable<unknown> }
}

export declare function countCollected(testModules: readonly CollectedTestModule[]): number

export interface TestCountRatchet {
  config: unknown
  onInit(vitest: { config: unknown }): void
  onTestRunEnd(
    testModules: readonly CollectedTestModule[],
    unhandledErrors: readonly unknown[],
    reason: 'passed' | 'interrupted' | 'failed',
  ): void
}

export declare function createTestCountRatchet(baseline?: string): TestCountRatchet