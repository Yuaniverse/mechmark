// Timing policy shared by the overlay and deterministic capture tests.
// Frames must START after injection completes: an older in-flight grab is
// not evidence that the application reacted to that wheel event.
(() => {
  'use strict';

  class ScrollStepObserver {
    constructor(after, { quietMs = 240, idleMs = 1400 } = {}) {
      this.after = after;
      this.quietMs = quietMs;
      this.idleMs = idleMs;
      this.stableSince = null;
      this.latest = null;
      this.outcome = null;
      this.samples = 0;
      this.moved = false;
      this.observedAt = null;
    }

    observe(result, capturedAt, now) {
      if (!Number.isFinite(capturedAt) || !Number.isFinite(now) || capturedAt < this.after) return;
      this.observedAt = now;
      this.latest = result;
      this.samples++;
      if (result.state === 'waiting') {
        this.stableSince = null;
        return;
      }
      if (result.contentChanged) {
        this.moved = true;
        this.outcome = result;
        this.stableSince = now;
      } else if (this.stableSince === null) {
        this.stableSince = now;
      }
    }

    settled(now) {
      // The stable gate has already accepted this terminal frame, and the
      // grab loop deliberately stops at the cap; no further sample can come.
      if (this.latest && this.latest.pushStatus === 'at-cap') return { ...this.latest, moved: this.moved };
      if (!Number.isFinite(now) || !this.latest || this.latest.state === 'waiting' || this.samples < 2) return null;
      // Time alone is not enough: require another actual capture spanning
      // the quiet interval, even if the capture source stops delivering.
      if (this.stableSince === null || now - this.stableSince < this.quietMs) return null;
      if (!this.moved && now - this.after < this.idleMs) return null;
      const latest = this.latest;
      return {
        ...latest,
        pushStatus: this.outcome && latest.state === this.outcome.state
          ? this.outcome.pushStatus : latest.pushStatus,
        moved: this.moved,
      };
    }
  }

  function nextStep(pxPerNotch, contentHeight, ceiling = 8) {
    if (!(pxPerNotch > 0) || !(contentHeight > 0)) return 1;
    // Round down so small viewports retain at least 45% overlap whenever
    // one native wheel notch permits it.
    return Math.max(1, Math.min(ceiling, Math.floor(contentHeight * 0.55 / pxPerNotch)));
  }

  function captureWaitMs(latencyMs, seed = false) {
    // Allow an in-flight stale grab plus fresh gate/quiet samples. Bounded
    // even for a permanently hung provider; fast continuous motion keeps
    // the original six-second pause behavior.
    const latency = Number.isFinite(latencyMs) ? Math.max(0, latencyMs) : 0;
    return Math.min(45000, Math.max(seed ? 15000 : 6000, latency * 4 + 1600));
  }

  window.ScrollCapturePolicy = { ScrollStepObserver, nextStep, captureWaitMs };
})();
