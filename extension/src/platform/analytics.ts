

export function setAnalyticsDemo(_isDemo: boolean): void {
  // no-op in the extension
}

export function track(_name: string, _props?: Record<string, unknown>): void {
  // no-op in the extension
}

export function trackOnce(_key: string, _name: string, ..._args: unknown[]): void {
  // no-op in the extension
}
