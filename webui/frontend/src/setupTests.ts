import { afterEach, beforeEach } from 'vitest'
import { configure } from '@testing-library/dom'
import { __resetGetSchedulerForTests, resetRemotesFetchCacheForTests } from './lib/api'
import { resetChatConnection } from './lib/chatConnection';
import { resetExpectedSpaVersion } from './lib/spaHello';
import { __resetUserPrefsCacheForTests } from './lib/userPrefs';
import { resetGithubReleaseCache } from './lib/githubRelease';
import { setBakedSpaVersionForTests } from './lib/spaVersion';
import { resetSpaSocketForTests } from './lib/spaSocket';
import { resetAgentTurnStoreForTests } from './lib/agentTurnStore';
import { resetChatHeaderSurfaceForTests } from './lib/chatHeaderSurface';

import '@testing-library/jest-dom';

// #592: default 1000ms findBy*/waitFor window is too tight for heavy mounts
// in a full parallel run (machine-speed flaky, membership moved between runs).
// See TESTING.md.
configure({ asyncUtilTimeout: 4000 })

// #581: drop the coalesced /v1/remotes/ cache after every test — the
// module-level TTL cache must never leak a previous test's remotes payload
// into the next mount (that made the remote-backed-teams test order-dependent).
afterEach(() => {
    resetRemotesFetchCacheForTests()
    // Cold-mount GET pacing holds module-level slots, so a never-settling mock
    // must not leak an occupied slot into the next case.
    __resetGetSchedulerForTests()
})

afterEach(() => {
    resetChatConnection();
    resetExpectedSpaVersion();
    resetGithubReleaseCache();
    setBakedSpaVersionForTests(null);
    // ADR-017 PR-4: the mux singleton + turn store are module-level state —
    // dropping them per-test keeps the 50+ legacy harnesses (stubbing
    // WebSocket and poking instances[0]) independent of each other.
    resetSpaSocketForTests();
    resetAgentTurnStoreForTests();
    resetChatHeaderSurfaceForTests();
    if (typeof window !== 'undefined') {
        // #1098: innerWidth is a getter-only accessor in this jsdom/Node pair.
        // defineProperty survives tests that redefined it (clamp/viewport
        // tests) where a bare assignment throws 'read only'.
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
    }
});

// Some Node + jsdom combinations (e.g. Node 26 with jsdom 29) do not expose
// window.localStorage as a bare global. Provide a tiny in-memory store so
// storage-backed tests (avatar theme, combo, sections, …) run anywhere. CI
// environments that already expose localStorage skip this branch entirely.
if (typeof globalThis.localStorage === 'undefined') {
    const store = new Map<string, string>()
    const shim: any = {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
            store.set(key, String(value))
            shim[key] = String(value)
        },
        removeItem: (key: string) => {
            store.delete(key)
            delete shim[key]
        },
        clear: () => {
            for (const key of store.keys()) {
                delete shim[key]
            }
            store.clear()
        },
        key: (index: number) => [...store.keys()][index] ?? null,
        get length() { return store.size },
    }
    globalThis.localStorage = shim
    if (typeof window !== 'undefined') {
        Object.defineProperty(window, 'localStorage', { value: shim, configurable: true })
    }
}

if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () {
        this.open = true;
    };
}

// #726: fetchUserPrefs dedupes via module-level cache/promise. Reset it before
// every test so re-stubbed fetch payloads are always observed.
beforeEach(() => {
    __resetUserPrefsCacheForTests();
});
if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function () {
        this.open = false;
        const event = new Event('close');
        this.dispatchEvent(event);
    };
}
// jsdom implements `scrollIntoView` as absent, not as a no-op, so component code
// that reveals itself — the add-agent wizard bringing its first field into the
// dialog's own scroll region — throws `TypeError` here and takes every test in
// the file with it. The stub records nothing and moves nothing, which is the
// honest shape for an environment with no layout engine: the CALL is a decision
// the component makes and a test can assert on it, while whether the region
// actually scrolls is a geometry question for
// `npm run measure:ci` (`measure-agent-identity-2096`) to answer in Chromium.
// Guarded, so a jsdom that starts shipping it keeps the real one.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = function () {
        /* no layout to scroll */
    };
}
