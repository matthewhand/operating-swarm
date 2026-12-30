import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App.tsx'
import { installDemoRuntime } from './lib/demo/demoMockInference'
import { isDemoMode } from './lib/demo/mode'
import { isThrottleError } from './lib/api'
import { VendorCatalogProvider } from './lib/providerVendors'
import { installPageTitle } from './lib/pageTitle'
import { applyAvatarMotionPreference } from './lib/motionPreference'
import './index.css'

if (isDemoMode()) {
  installDemoRuntime()
}

// #1225: the tab title mirrors the server label (`Operating Swarm: <name>`)
// and follows hostname edits live — no reload needed.
installPageTitle()

// Mirror the avatar-motion preference onto <html> before first paint.
// The unset default is always, so the reduced-motion CSS gate has to see
// data-avatar-motion on load, not one frame late.
applyAvatarMotionPreference()

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // #726: never retry a 429 — it just burns the throttle budget faster.
      // Retry other errors once, after a 1s pause.
      retry: (failureCount, error) => {
        if (isThrottleError(error)) return false
        return failureCount < 1
      },
      retryDelay: (_, error) =>
        isThrottleError(error) ? Math.max((error as { retryAfter?: number }).retryAfter ?? 0, 5) * 1000 : 1000,
      refetchOnWindowFocus: false,
      staleTime: 30_000,
    },
  },
})


/** Last-resort error boundary: a render crash shows a recoverable panel
 * instead of a blank page. */
class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('Unhandled render error:', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: '2rem', fontFamily: 'system-ui, sans-serif' }}>
          <h1 style={{ fontSize: '1.25rem', marginBottom: '0.5rem' }}>
            Something went wrong
          </h1>
          <p style={{ opacity: 0.8, marginBottom: '1rem' }}>
            The interface hit an unexpected error. Reloading usually fixes it.
          </p>
          <pre
            style={{
              whiteSpace: 'pre-wrap',
              background: 'rgba(127,127,127,0.15)',
              padding: '0.75rem',
              borderRadius: '0.5rem',
              marginBottom: '1rem',
            }}
          >
            {this.state.error.message}
          </pre>
          <button type="button" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        {/* #1827 — one fetch of the vendor catalogue, at the root, so no leaf
            chrome component owns a request. Every provider surface reads this
            context; a component tree with no provider reads an empty catalogue
            and shows its honest empty state. */}
        <VendorCatalogProvider>
          <App />
        </VendorCatalogProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  </React.StrictMode>,
)
