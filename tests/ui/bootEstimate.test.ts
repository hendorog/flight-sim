import { describe, expect, it } from 'vitest';
import { BOOT_DEFAULTS, BOOT_ORDER, BootClock, bootBucket, expectedPhases, markWarm, parseBootHistory, recordBoot, remainingText } from '../../src/ui/bootEstimate';

const total = (r: Record<string, number>): number => Object.values(r).reduce((a, b) => a + b, 0);

describe('boot time estimate', () => {
  it('every default phase is one of the load\'s phases', () => {
    for (const phases of Object.values(BOOT_DEFAULTS)) for (const label of Object.keys(phases)) expect(BOOT_ORDER).toContain(label);
  });

  it('a first load expects the development machine\'s times; a bucket seen expects its own', () => {
    let h = parseBootHistory(null);
    expect(expectedPhases(h, bootBucket('present', 'seed-cold'))).toEqual({ ...BOOT_DEFAULTS['seed-cold'] });
    h = recordBoot(h, bootBucket('present', 'default'), { Loading: 400, Aircraft: 100 });
    expect(expectedPhases(h, bootBucket('present', 'default'))).toEqual({ Loading: 400, Aircraft: 100 });
    // Blended half and half with the next load; a phase that load did not have is gone.
    h = recordBoot(h, bootBucket('present', 'default'), { Loading: 800 });
    expect(expectedPhases(h, bootBucket('present', 'default'))).toEqual({ Loading: 600 });
  });

  it('a bucket not yet seen is scaled by how this machine did on the ones it has seen', () => {
    const twice: Record<string, number> = {};
    for (const [label, ms] of Object.entries(BOOT_DEFAULTS.default)) twice[label] = 2 * ms;
    const h = recordBoot(parseBootHistory(null), bootBucket('present', 'default'), twice);
    expect(total(expectedPhases(h, bootBucket('present', 'seed-warm')))).toBeCloseTo(2 * total({ ...BOOT_DEFAULTS['seed-warm'] }), 0);
  });

  it('the history survives a round trip and rejects anything else', () => {
    const h = markWarm(recordBoot(parseBootHistory(null), bootBucket('cretaceous', 'seed-warm'), { Loading: 500 }), '42:cretaceous:abc', true);
    expect(parseBootHistory(JSON.stringify(h))).toEqual(h);
    expect(parseBootHistory('{"v":2}').buckets).toEqual({});
    expect(parseBootHistory('not json').warm).toEqual([]);
    expect(parseBootHistory(JSON.stringify({ v: 1, buckets: { 'present|nonsense': { Loading: 1 }, 'present|default': { Loading: 'x', Aircraft: 5 } }, warm: [1, 'a'] }))).toEqual({ v: 1, buckets: { 'present|default': { Aircraft: 5 } }, warm: ['a'] });
    expect(markWarm(markWarm(markWarm(markWarm(h, 'a', true), 'b', true), 'c', true), 'd', true).warm).toEqual(['d', 'c', 'b']);
  });

  it('the clock: fraction and time left through a load that runs to expectation', () => {
    const c = new BootClock({ Loading: 1000, 'Shaping the land': 6000, Aircraft: 3000 });
    expect(c.plan(500)).toMatchObject({ remainingMs: 9500, phaseMs: 500, remainingAfterMs: 9000, overrunMs: 0 });
    expect(c.plan(500).fraction).toBeCloseTo(0.05, 6);
    expect(c.plan(500).phaseEndFraction).toBeCloseTo(0.1, 6);
    c.begin('Shaping the land', 1000);
    expect(c.plan(4000).fraction).toBeCloseTo(0.4, 6);
    expect(c.plan(4000).phaseEndFraction).toBeCloseTo(0.7, 6);
    c.begin('Aircraft', 7000);
    expect(c.plan(10000)).toMatchObject({ fraction: 1, remainingMs: 0 });
    expect(c.finish(10000)).toEqual({ Loading: 1000, 'Shaping the land': 6000, Aircraft: 3000 });
  });

  it('the clock: a phase that overruns holds the time left at what follows it, and the fraction never reaches one', () => {
    const c = new BootClock({ Loading: 1000, 'Shaping the land': 6000, Aircraft: 3000 });
    c.begin('Shaping the land', 1000);
    const p = c.plan(12000);
    expect(p).toMatchObject({ phaseMs: 0, remainingMs: 3000, overrunMs: 5000 });
    expect(p.fraction).toBeCloseTo(0.8, 6);
    // A phase the estimate did not know (and 'Ready') has nothing after it and is not recorded.
    c.begin('Ready', 13000);
    expect(c.finish(13100)).toEqual({ Loading: 1000, 'Shaping the land': 12000 });
  });

  it('the clock: a load that turns out to be another kind takes its times for what is left', () => {
    const c = new BootClock({ Loading: 1000, 'Shaping the land': 6000 });
    c.setExpected({ Loading: 1000, 'Shaping the land': 24000 });
    expect(c.plan(1000).remainingMs).toBe(24000);
  });

  it('the countdown rounds up to five seconds above ten and to minutes above ninety', () => {
    expect(remainingText(200)).toBe('About 3 minutes left');
    expect(remainingText(44)).toBe('About 45 seconds left');
    expect(remainingText(11)).toBe('About 15 seconds left');
    expect(remainingText(10)).toBe('About 10 seconds left');
    expect(remainingText(7)).toBe('About 7 seconds left');
    expect(remainingText(2)).toBe('Almost ready');
  });
});
