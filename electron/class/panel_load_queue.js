'use strict';

// Only queued work is replaced on group changes; requests already running keep their slots.
class PanelLoadQueue {
  constructor(run, concurrency = 8, onChange = () => {}) {
    this.run = run;
    this.concurrency = concurrency;
    this.onChange = onChange;
    this.pending = [];
    this.inFlight = new Set();
    this.enabled = false;
    this.draining = false;
    this.selected = new Set();
    this.finished = new Set();
    this.failed = new Set();
  }

  replace(panels) {
    this.enabled = true;
    const seen = new Set();
    this.pending = panels.filter(panel => {
      const key = String(panel.panel_id || panel.url);
      if (seen.has(key)) return false;
      seen.add(key);
      return !this.inFlight.has(key);
    });
    this.selected = seen;
    this.finished = new Set();
    this.failed = new Set();
    this.report();
    this.drain();
  }

  report() {
    const running = [...this.selected].filter(key => this.inFlight.has(key)).length;
    this.onChange({ total: this.selected.size, completed: this.finished.size, failed: this.failed.size,
      running, queued: this.pending.length });
  }

  stop() {
    this.enabled = false;
    this.pending = [];
  }

  drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.enabled && this.pending.length && this.inFlight.size < this.concurrency) {
        const panel = this.pending.shift();
        const key = String(panel.panel_id || panel.url);
        this.inFlight.add(key);
        this.report();
        let completed = false;
        const done = (status) => {
          if (completed) return;
          completed = true;
          this.inFlight.delete(key);
          if (this.enabled && this.selected.has(key)) {
            this.finished.add(key);
            if (status === 'failed') this.failed.add(key);
          }
          if (this.enabled) this.report();
          this.drain();
        };
        try { this.run(panel, done); } catch (_) { done('failed'); }
      }
    } finally {
      this.draining = false;
    }
  }
}

module.exports = { PanelLoadQueue };
