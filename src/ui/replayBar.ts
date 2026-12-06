// The instant replay's bar (sim/replay.ts): play / pause, a scrubber over the recording, the speed chips and Exit.
// The shell owns the playback; this only shows it and reports what the pilot asks for.

import { el } from './dom';

export interface ReplayBarHost {
  toggle(): void;
  /** Scrub to a fraction 0..1 of the recording. */
  seek(fraction: number): void;
  setSpeed(speed: number): void;
  exit(): void;
}

export interface ReplayBarModel {
  /** Playback position and the recording's length, s. */
  time: number;
  duration: number;
  playing: boolean;
  speed: number;
}

export class ReplayBar {
  private readonly root: HTMLElement;
  private readonly play: HTMLButtonElement;
  private readonly range: HTMLInputElement;
  private readonly label: HTMLElement;
  private readonly chips = new Map<number, HTMLButtonElement>();
  private dragging = false;

  constructor(parent: HTMLElement, speeds: readonly number[], host: ReplayBarHost) {
    this.root = el('div', 'replay-bar hidden', parent);
    el('b', 'replay-tag', this.root, 'REPLAY');
    this.play = el('button', 'replay-play', this.root, 'Pause');
    this.play.title = 'Play / pause (Space)';
    this.play.addEventListener('click', () => host.toggle());
    this.range = el('input', '', this.root);
    this.range.type = 'range';
    this.range.min = '0';
    this.range.max = '1000';
    this.range.title = 'Scrub (Left / Right: 2 s, with Shift: 10 s)';
    this.range.addEventListener('pointerdown', () => (this.dragging = true));
    this.range.addEventListener('pointerup', () => (this.dragging = false));
    this.range.addEventListener('input', () => host.seek(Number(this.range.value) / 1000));
    this.label = el('output', '', this.root, '');
    const chips = el('div', 'chips', this.root);
    for (const s of speeds) {
      const b = el('button', '', chips, s === 0.25 ? '¼×' : s === 0.5 ? '½×' : `${s}×`);
      b.title = 'Playback speed (, slower  . faster)';
      b.addEventListener('click', () => host.setSpeed(s));
      this.chips.set(s, b);
    }
    const exit = el('button', 'primary', this.root, 'Back to flight · Esc');
    exit.addEventListener('click', () => host.exit());
    el('span', 'replay-hint', this.root, 'C: change view');
  }

  show(on: boolean): void {
    this.root.classList.toggle('hidden', !on);
    this.dragging = false;
  }

  update(m: ReplayBarModel): void {
    this.play.textContent = m.playing ? 'Pause' : 'Play';
    if (!this.dragging) {
      const p = m.duration > 0 ? Math.round((m.time / m.duration) * 1000) : 0;
      this.range.value = String(p);
      this.range.style.setProperty('--p', `${p / 10}%`);
    }
    this.label.textContent = `−${Math.max(0, m.duration - m.time).toFixed(1)} s`;
    for (const [s, b] of this.chips) b.classList.toggle('active', s === m.speed);
  }
}
