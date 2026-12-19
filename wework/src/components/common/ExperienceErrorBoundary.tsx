import { Component, type ReactNode } from 'react'
import { captureError } from '@/telemetry/client'

export class ExperienceErrorBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error) {
    console.error('[Wework] Experience failed', error)
    captureError(error)
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}
