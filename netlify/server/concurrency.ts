// Counts the requests in progress and reports their time-weighted mean since
// the last read, so a report covers the whole interval between two reads
// instead of the instant one of them happens to run.
export const createConcurrencyTracker = (now: () => number = () => performance.now()) => {
  let inFlight = 0;
  let weighted = 0;
  let windowStart = now();
  let lastChange = windowStart;

  const settle = () => {
    const at = now();
    weighted += inFlight * (at - lastChange);
    lastChange = at;
    return at;
  };

  return {
    async track<T>(work: () => Promise<T>): Promise<T> {
      settle();
      inFlight++;
      try {
        return await work();
      } finally {
        settle();
        inFlight--;
      }
    },

    read(): number {
      const at = settle();
      const elapsed = at - windowStart;
      const mean = elapsed > 0 ? weighted / elapsed : inFlight;
      weighted = 0;
      windowStart = at;
      return mean;
    },
  };
};
