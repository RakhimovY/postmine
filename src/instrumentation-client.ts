// Runs before the app's own code on every page. iOS 16 Safari and Chrome 105 lack these two; X Circle calls both.
if (!Promise.withResolvers) {
  Promise.withResolvers = function <T>(this: PromiseConstructor) {
    let resolve!: PromiseWithResolvers<T>['resolve'];
    let reject!: PromiseWithResolvers<T>['reject'];
    const promise = new this<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

if (!AbortSignal.any) {
  AbortSignal.any = (signals: AbortSignal[]) => {
    const controller = new AbortController();
    for (const signal of signals) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }
      // The listener leaves with the combined signal's own abort.
      signal.addEventListener('abort', () => controller.abort(signal.reason), { signal: controller.signal });
    }
    return controller.signal;
  };
}
