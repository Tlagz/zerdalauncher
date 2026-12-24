import { Component, createRef, type AnimationEvent, type ReactNode } from 'react';
import { reducedMotion } from './viewTransition';

const ENTRANCES = new Set(['cardIn', 'rowIn', 'riseIn']);
/** Measuring very long lists on every change would cost more than the effect is worth. */
const MAX_ITEMS = 200;

type Positions = Map<string, DOMRect>;

/**
 * A list whose items glide to their new places when it's sorted, filtered or
 * something is removed. Items are the descendants marked with data-flip="<id>".
 * It's a class because only getSnapshotBeforeUpdate sees the DOM right before a change.
 */
export class FlipList extends Component<{ className?: string; children: ReactNode }> {
  private ref = createRef<HTMLDivElement>();
  private running = new Map<string, Animation>();

  private items(): HTMLElement[] {
    return [...(this.ref.current?.querySelectorAll<HTMLElement>('[data-flip]') ?? [])];
  }

  getSnapshotBeforeUpdate(): Positions | null {
    if (reducedMotion()) return null;
    const items = this.items();
    if (!items.length || items.length > MAX_ITEMS) return null;
    return new Map(items.map((el) => [el.dataset.flip!, el.getBoundingClientRect()]));
  }

  componentDidUpdate(_props: unknown, _state: unknown, before: Positions | null) {
    if (!before) return;
    const items = this.items();
    const old = [...before.keys()];
    if (items.length === old.length && items.every((el, i) => el.dataset.flip === old[i])) return;
    // Measure the final layout, without the previous glide still applied.
    for (const a of this.running.values()) a.cancel();
    this.running.clear();
    const after = items.map((el) => el.getBoundingClientRect());
    items.forEach((el, i) => {
      const id = el.dataset.flip!;
      const from = before.get(id);
      if (!from) return;
      const dx = from.left - after[i].left;
      const dy = from.top - after[i].top;
      // Skip what barely moved, and what would fly in from far outside the window.
      if (Math.hypot(dx, dy) < 1 || Math.abs(dy) > window.innerHeight) return;
      const a = el.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0px 0px' }], {
        duration: 380,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
      });
      this.running.set(id, a);
      a.onfinish = () => this.running.get(id) === a && this.running.delete(id);
    });
  }

  /** Moving a node in the DOM restarts its CSS animations; a settled item must not "enter" again. */
  private settle = (e: AnimationEvent) => {
    const el = e.target as HTMLElement;
    if (el.dataset.flip && ENTRANCES.has(e.animationName)) el.dataset.settled = '';
  };

  render() {
    return (
      <div ref={this.ref} className={this.props.className} onAnimationEnd={this.settle}>
        {this.props.children}
      </div>
    );
  }
}
