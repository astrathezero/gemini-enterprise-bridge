'use strict';

/**
 * Parallel prompts across webchat tabs.
 *
 * A webchat tab answers one prompt at a time, so a request leases one tab for
 * its whole run (main prompt plus tool-call fix prompts, which must land in
 * the same conversation) and gives it back at the end. Requests for the same
 * platform run side by side, one per open tab of that platform; when every
 * tab is leased they wait, oldest first.
 *
 * ThreadLocks keeps two requests from writing into the same webchat
 * conversation at once (a client that times out and resends, for example):
 * the second waits until the first has recorded its reply, then plans again.
 */

const POLL_MS = 100;

class TabPool {
  /**
   * @param {object} o
   * @param {(platform: string) => object[]} o.liveTabs  live tab records of a platform
   * @param {(a: object, b: object) => number} [o.compare] tab preference, negative = a first
   * @param {(platform: string) => number} [o.capFor] max leases for a platform (Infinity = one per tab)
   * @param {(platform: string) => string} [o.keyOf] platform name normaliser
   * @param {(tab: object) => boolean} [o.isBusy] tab still answering outside any lease
   */
  constructor({ liveTabs, compare = null, capFor = null, keyOf = null, isBusy = null } = {}) {
    this.isBusy = isBusy || (() => false);
    this.liveTabs = liveTabs;
    this.compare = compare;
    this.capFor = capFor || (() => Infinity);
    this.keyOf = keyOf || ((p) => p || 'default');
    this.leases = new Map(); // tab record -> { platform, since, label }
    this.waiters = []; // FIFO
    this.timer = null;
  }

  isLeased(tab) {
    return this.leases.has(tab);
  }

  leaseOf(tab) {
    return this.leases.get(tab) || null;
  }

  leasedCount(platform) {
    const key = this.keyOf(platform);
    let n = 0;
    for (const lease of this.leases.values()) if (lease.platform === key) n++;
    return n;
  }

  waitingCount(platform) {
    if (platform === undefined) return this.waiters.length;
    const key = this.keyOf(platform);
    return this.waiters.filter((w) => w.platform === key).length;
  }

  /**
   * Resolves with { tab, release } once a tab of `platform` is free.
   *   only(tab)     the tab must satisfy this (e.g. the one holding a conversation)
   *   prefer(tab)   among free tabs, these come first; a number ranks them, highest first
   *   exclude       Set of tab records never to hand out
   *   missingMs     reject when the platform has no live (or only excluded) tab this long
   */
  acquire({ platform, only = null, prefer = null, exclude = null, missingMs = 10000, label = null } = {}) {
    const key = this.keyOf(platform);
    return new Promise((resolve, reject) => {
      const waiter = { platform: key, rawPlatform: platform, only, prefer, exclude, missingMs, label, resolve, reject, since: Date.now(), missingSince: null };
      this.waiters.push(waiter);
      this.pump();
    });
  }

  /** Hands free tabs to waiters, oldest first. A waiter that cannot be served does not block later ones. */
  pump() {
    const now = Date.now();
    for (const waiter of [...this.waiters]) {
      const candidates = (this.liveTabs(waiter.rawPlatform) || []).filter(
        (tab) => !(waiter.exclude && waiter.exclude.has(tab)) && (!waiter.only || waiter.only(tab))
      );
      if (!candidates.length) {
        if (waiter.missingSince === null) waiter.missingSince = now;
        if (now - waiter.missingSince >= waiter.missingMs) {
          this.drop(waiter);
          const err = new Error('no tab available');
          err.code = 'NO_TAB';
          waiter.reject(err);
        }
        continue;
      }
      waiter.missingSince = null;
      if (this.leasedCount(waiter.platform) >= this.capFor(waiter.rawPlatform)) continue;
      const free = candidates.filter((tab) => !this.leases.has(tab) && !this.isBusy(tab));
      if (!free.length) continue;
      const tab = this.pick(free, waiter.prefer);
      this.leases.set(tab, { platform: waiter.platform, since: now, label: waiter.label });
      this.drop(waiter);
      let released = false;
      waiter.resolve({
        tab,
        release: () => {
          if (released) return;
          released = true;
          this.leases.delete(tab);
          this.pump();
        }
      });
    }
    this.schedule();
  }

  pick(free, prefer) {
    const sorted = [...free];
    if (this.compare) sorted.sort(this.compare);
    // Array.sort is stable, so `compare` still decides between equal ranks.
    if (prefer) sorted.sort((a, b) => Number(prefer(b)) - Number(prefer(a)));
    return sorted[0];
  }

  drop(waiter) {
    const i = this.waiters.indexOf(waiter);
    if (i >= 0) this.waiters.splice(i, 1);
  }

  // Tabs connect, disconnect and change URL without telling the pool, so
  // waiters are re-checked on a short timer while any are queued.
  schedule() {
    if (this.waiters.length && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.pump();
      }, POLL_MS);
      if (typeof this.timer.unref === 'function') this.timer.unref();
    }
  }
}

class ThreadLocks {
  constructor() {
    this.locks = new Map(); // key -> { promise, release }
  }

  isLocked(key) {
    return this.locks.has(key);
  }

  /** Resolves when `key` is free; does not take it. */
  wait(key) {
    const lock = this.locks.get(key);
    return lock ? lock.promise : Promise.resolve();
  }

  /** Takes `key` (synchronously; caller checked isLocked) and returns the release function. */
  take(key) {
    let release;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    const entry = { promise };
    entry.release = () => {
      if (this.locks.get(key) === entry) this.locks.delete(key);
      release();
    };
    this.locks.set(key, entry);
    return entry.release;
  }
}

module.exports = { TabPool, ThreadLocks };
