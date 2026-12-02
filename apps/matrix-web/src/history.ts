import { Direction, type EventTimeline, type MatrixEvent } from 'matrix-js-sdk';
import { timelineLimit } from './rooms.ts';

export const historyPageSize = 40;
const displayLimit = 300;

export type HistoryState = 'ready' | 'loading' | 'start' | 'limit' | 'retry';
export type HistoryView = { state: HistoryState; revision: number };

export class MatrixHistoryWindow {
  readonly live: EventTimeline;
  private anchor?: MatrixEvent;
  private request?: AbortController;
  private revision = 0;
  private failed = false;

  constructor(live: EventTimeline) {
    this.live = live;
    this.anchor = live.getEvents().slice(-timelineLimit)[0];
  }

  private available() {
    const seen = new Set<EventTimeline>();
    const parts: MatrixEvent[][] = [];
    let count = 0;
    let oldest = this.live;
    for (let timeline: EventTimeline | null = this.live; timeline && count < displayLimit && seen.size < 16;
      timeline = timeline.getNeighbouringTimeline(Direction.Backward)) {
      if (seen.has(timeline)) break;
      seen.add(timeline);
      const portion = timeline.getEvents().slice(-(displayLimit - count));
      oldest = timeline;
      count += portion.length;
      parts.push(portion);
    }
    return { events: parts.reverse().flat(), oldest };
  }

  private range(events: MatrixEvent[]) {
    const index = this.anchor ? events.indexOf(this.anchor) : -1;
    // The SDK prepends into its cache before the caller finishes authorization.
    if (index < 0 && !this.anchor && (this.request || this.failed)) return events.length;
    return Math.max(0, index < 0 ? events.length - timelineLimit : index);
  }

  visible() {
    const { events } = this.available();
    if (!this.anchor && !this.request && !this.failed) this.anchor = events.slice(-timelineLimit)[0];
    return events.slice(this.range(events));
  }

  view(): HistoryView {
    const { events, oldest } = this.available();
    const start = this.range(events);
    const state = this.request ? 'loading' : this.failed ? 'retry' : events.length - start >= displayLimit ? 'limit'
      : start > 0 || oldest.getPaginationToken(Direction.Backward) ? 'ready' : 'start';
    return { state, revision: this.revision };
  }

  begin() {
    const { state } = this.view();
    if (state !== 'ready' && state !== 'retry') return undefined;
    const { events, oldest } = this.available();
    this.request = new AbortController();
    this.failed = false;
    return { request: this.request, target: this.range(events) > 0 ? undefined : oldest };
  }

  finish(request: AbortController, authorized: boolean) {
    if (this.request !== request) return false;
    if (authorized) {
      const { events } = this.available();
      this.anchor = events[Math.max(0, this.range(events) - historyPageSize)];
      this.revision++;
    } else this.failed = true;
    this.request = undefined;
    return true;
  }

  close() {
    this.request?.abort();
    this.request = undefined;
  }
}
