import { act, createRef, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveEventOccurrences, type OccurrenceWindow } from '../../domain/recurrence';
import type { CalendarEvent, Sticker } from '../../domain/types';
import { isDateKey } from '../../domain/validation';
import { MonthView, type MonthViewHandle } from './MonthView';

let container: HTMLDivElement, root: Root;
const handle = createRef<MonthViewHandle>();
let onSelect: ReturnType<typeof vi.fn<(value: string) => void>>, label: ReturnType<typeof vi.fn<(value: string) => void>>;
beforeEach(() => {
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  onSelect = vi.fn(); label = vi.fn();
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); });
function mount(extra: Partial<ComponentProps<typeof MonthView>> = {}) {
  act(() => root.render(<MonthView ref={handle} navigation="paged" weekStartsOn={0} displayTimezone="Asia/Taipei"
    calendarGridMode="adaptive" resolveOccurrences={() => []} stickers={[]} calendars={[]}
    selectedDate="2026-02-15" todayKey="2026-02-15" flashToday={false}
    onSelectDate={onSelect} onPeriodLabelChange={label} {...extra} />));
  return container.querySelector<HTMLDivElement>('.cal-month-scroll')!;
}
const cell = (key: string) => container.querySelector<HTMLButtonElement>(`[data-date-key="${key}"]`)!;
const rows = () => container.querySelectorAll('.cal-week-row').length;
const tabStops = () => container.querySelectorAll('.cal-cell[tabindex="0"]').length;
function press(key: string, value: string) {
  act(() => { cell(key).focus(); cell(key).dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })); });
}
function pointer(element: HTMLElement, type: string, x: number, y: number, primary = true) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { clientX: { value: x }, clientY: { value: y }, pointerId: { value: 1 }, pointerType: { value: 'touch' }, isPrimary: { value: primary } });
  act(() => { element.dispatchEvent(event); });
}

describe('single-month navigation (DP-225)', () => {
  it.each([
    ['2026-02-15', 0, 'adaptive', 4], ['2026-11-15', 1, 'adaptive', 6],
    ['2026-12-15', 1, 'adaptive', 5], ['2026-02-15', 0, 'fixed-six', 6],
  ] as const)('fits %s with start %s / %s into %s rows', (todayKey, weekStartsOn, calendarGridMode, count) => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(540);
    mount({ todayKey, selectedDate: todayKey, weekStartsOn, calendarGridMode });
    expect(rows()).toBe(count); expect(tabStops()).toBe(1);
    expect(container.querySelector<HTMLElement>('.cal-week-row')!.style.height).toBe(`${Math.floor(540 / count)}px`);
    expect(container.querySelectorAll('.cal-cell')).toHaveLength(count * 7);
  });

  it('pages exactly one month across years without selecting or stealing toolbar focus', () => {
    const toolbar = document.createElement('button'); document.body.append(toolbar);
    try {
      mount({ initialDateKey: '2026-11-15' }); toolbar.focus();
      act(() => handle.current!.page(1)); expect(label).toHaveBeenLastCalledWith('2026年 12月');
      act(() => handle.current!.page(1)); expect(label).toHaveBeenLastCalledWith('2027年 1月');
      act(() => handle.current!.page(-1)); expect(label).toHaveBeenLastCalledWith('2026年 12月');
      expect(document.activeElement).toBe(toolbar); expect(onSelect).not.toHaveBeenCalled(); expect(tabStops()).toBe(1);
    } finally { toolbar.remove(); }
  });

  it.each(['0100-01-01', '9999-12-31'])('clamps month paging and resolver windows at %s', key => {
    const resolve = vi.fn<(window: OccurrenceWindow) => []>(() => []);
    mount({ initialDateKey: key, resolveOccurrences: resolve });
    const before = label.mock.lastCall;
    act(() => handle.current!.page(key.startsWith('0100') ? -1 : 1));
    expect(label.mock.lastCall).toEqual(before);
    for (const [window] of resolve.mock.calls) {
      expect(isDateKey(window.startDate)).toBe(true); expect(isDateKey(window.endDate)).toBe(true);
      expect(window.startDate <= window.endDate).toBe(true);
    }
    expect(tabStops()).toBe(1);
  });

  it('keeps a single keyboard stop while clamping Jan 31 and crossing month boundaries', () => {
    mount({ initialDateKey: '2026-01-31', weekStartsOn: 1 });
    press('2026-01-31', 'PageDown'); expect(document.activeElement).toBe(cell('2026-02-28'));
    press('2026-02-28', 'ArrowDown'); expect(document.activeElement).toBe(cell('2026-03-07'));
    expect(label).toHaveBeenLastCalledWith('2026年 3月');
    press('2026-03-07', 'Home'); expect(document.activeElement).toBe(cell('2026-03-02'));
    press('2026-03-02', 'End'); expect(document.activeElement).toBe(cell('2026-03-08'));
    expect(tabStops()).toBe(1); expect(onSelect).not.toHaveBeenCalled();
  });

  it('uses display-zone today, brings it into a short viewport, and hands off its month', () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(140);
    mount({ initialDateKey: '2027-01-15', todayKey: '2026-02-28', displayTimezone: 'America/New_York' });
    act(() => handle.current!.scrollToToday(true));
    expect(label).toHaveBeenLastCalledWith('2026年 2月');
    expect(handle.current!.getVisibleDate()).toBe('2026-02-04');
    expect(container.querySelector('.cal-month-scroll')!.scrollTop).toBe(92);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('opens an adjacent date without replacing the sheet trigger or changing month', () => {
    mount({ initialDateKey: '2026-11-15', weekStartsOn: 1 });
    const adjacent = cell('2026-10-26');
    act(() => { adjacent.focus(); adjacent.click(); });
    expect(onSelect).toHaveBeenCalledWith('2026-10-26');
    expect(label).toHaveBeenLastCalledWith('2026年 11月'); expect(document.activeElement).toBe(adjacent);
  });

  it('moves adjacent-cell focus into the destination month and reveals keyboard dates in short viewports', () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(140);
    const scroll = mount({ initialDateKey: '2026-11-15', weekStartsOn: 1 });
    act(() => { cell('2026-10-26').focus(); handle.current!.page(1); });
    expect(document.activeElement).toBe(cell('2026-12-26'));
    expect(scroll.scrollTop).toBeGreaterThan(0);
    press('2026-12-26', 'Home'); expect(document.activeElement).toBe(cell('2026-12-21'));
  });

  it('swipes once, suppresses its click, and accepts the next tap and keyboard click', () => {
    const scroll = mount();
    pointer(scroll, 'pointerdown', 260, 300); pointer(scroll, 'pointermove', 120, 302); pointer(scroll, 'pointerup', 100, 302);
    expect(label).toHaveBeenLastCalledWith('2026年 3月');
    act(() => { cell('2026-03-15').dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true, cancelable: true })); });
    expect(onSelect).not.toHaveBeenCalled();
    pointer(scroll, 'pointerdown', 150, 300); pointer(scroll, 'pointerup', 150, 300);
    act(() => { cell('2026-03-15').dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true })); });
    expect(onSelect).toHaveBeenLastCalledWith('2026-03-15');
    pointer(scroll, 'pointerdown', 100, 300); pointer(scroll, 'pointerup', 260, 300);
    act(() => { cell('2026-02-15').click(); });
    expect(onSelect).toHaveBeenLastCalledWith('2026-02-15');
  });

  it.each(['vertical', 'cancel', 'multitouch', 'short'])('does not flip for a %s gesture', kind => {
    const scroll = mount();
    pointer(scroll, 'pointerdown', 260, 300);
    if (kind === 'vertical') pointer(scroll, 'pointermove', 255, 400);
    if (kind === 'cancel') pointer(scroll, 'pointercancel', 200, 300);
    if (kind === 'multitouch') pointer(scroll, 'pointerdown', 200, 300, false);
    pointer(scroll, 'pointerup', kind === 'short' ? 230 : 100, 301);
    expect(label).toHaveBeenLastCalledWith('2026年 2月'); expect(tabStops()).toBe(1);
  });

  it('shares spanning-event continuation, sticker, and lunar content with continuous mode', () => {
    const now = '2026-02-01T00:00:00.000Z';
    const event: CalendarEvent = { id: 'event', calendarId: 'calendar', title: '跨日旅行', allDay: true, startDate: '2026-02-15', endDate: '2026-02-16',
      location: null, notes: null, reminderMinutes: [], recurrence: null, sharingScope: 'inherit', createdAt: now, updatedAt: now };
    const sticker: Sticker = { id: 'sticker', calendarId: 'calendar', date: '2026-02-16', glyph: '🎂', assetKey: null, sortOrder: 0, createdAt: now, updatedAt: now };
    const resolve: ComponentProps<typeof MonthView>['resolveOccurrences'] = window => resolveEventOccurrences({ events: [event], eventExceptions: [] }, window);
    mount({ resolveOccurrences: resolve, stickers: [sticker] });
    const content = cell('2026-02-16').textContent;
    expect(content).toContain('續 跨日旅行'); expect(content).toContain('🎂');
    mount({ navigation: 'continuous', resolveOccurrences: resolve, stickers: [sticker] });
    expect(cell('2026-02-16').textContent).toBe(content); expect(rows()).toBe(53);
  });
});

describe('other-month days in paged mode (DP-257)', () => {
  const day = (key: string) => cell(key).querySelector<HTMLElement>('.cal-cell-day')!;

  it('marks leading and trailing days of the neighbouring months, not the shown month', () => {
    // November 2026 starting on Monday: 10/26–10/31 lead, 12/1–12/6 trail.
    mount({ initialDateKey: '2026-11-15', todayKey: '2026-11-20', selectedDate: '2026-11-20', weekStartsOn: 1 });
    for (const key of ['2026-10-26', '2026-10-31', '2026-12-01', '2026-12-06']) {
      expect(cell(key).dataset.outside).toBe('true');
      expect(cell(key).style.background).toBe('var(--surface-2)');
      expect(day(key).style.color).toBe('var(--muted)');
      expect(day(key).style.fontWeight).toBe('500');
    }
    for (const key of ['2026-11-02', '2026-11-30']) {
      expect(cell(key).dataset.outside).toBeUndefined();
      // One month per page, so no alternating-month zebra either.
      expect(cell(key).style.background).toBe('transparent');
      expect(day(key).style.color).toBe('var(--fg)');
    }
    // The first of the next month still says which month it is, but muted.
    expect(day('2026-12-01').textContent).toBe('12月');
    expect(day('2026-11-01').style.color).toBe('var(--accent-text)');
  });

  it('keeps today and the selection visible on an other-month day', () => {
    mount({ initialDateKey: '2026-11-15', todayKey: '2026-12-02', selectedDate: '2026-10-27', weekStartsOn: 1 });
    expect(cell('2026-12-02').style.background).toBe('var(--today-bg)');
    expect(day('2026-12-02').style.color).toBe('var(--today-fg)');
    expect(day('2026-10-27').style.color).toBe('var(--accent-text)');
    expect(day('2026-10-27').style.fontWeight).toBe('800');
  });

  it('follows the page when it changes month', () => {
    mount({ initialDateKey: '2026-11-15', weekStartsOn: 1 });
    expect(cell('2026-12-01').dataset.outside).toBe('true');
    act(() => handle.current!.page(1));
    expect(cell('2026-12-01').dataset.outside).toBeUndefined();
    expect(cell('2026-11-30').dataset.outside).toBe('true');
  });

  it('leaves continuous mode unmarked', () => {
    mount({ navigation: 'continuous', initialDateKey: '2026-11-15', weekStartsOn: 1 });
    expect(container.querySelectorAll('[data-outside]')).toHaveLength(0);
  });
});

describe('swipe direction in paged mode (DP-261)', () => {
  const page = () => container.querySelector<HTMLElement>('.cal-month-paged')!;

  it('turns the month with up and down swipes, and ignores sideways ones', () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(540);
    const scroll = mount({ swipe: 'vertical' });
    expect(page().dataset.swipe).toBe('vertical');
    // Swipe up: the next month.
    pointer(scroll, 'pointerdown', 200, 420); pointer(scroll, 'pointermove', 202, 300); pointer(scroll, 'pointerup', 202, 280);
    expect(label).toHaveBeenLastCalledWith('2026年 3月');
    expect(onSelect).not.toHaveBeenCalled();
    // Swipe down: back again.
    pointer(scroll, 'pointerdown', 200, 200); pointer(scroll, 'pointermove', 201, 320); pointer(scroll, 'pointerup', 201, 360);
    expect(label).toHaveBeenLastCalledWith('2026年 2月');
    // Sideways no longer turns pages.
    const calls = label.mock.calls.length;
    pointer(scroll, 'pointerdown', 260, 300); pointer(scroll, 'pointermove', 120, 302); pointer(scroll, 'pointerup', 100, 302);
    expect(label.mock.calls.length).toBe(calls);
  });

  it('keeps sideways paging where the month is too tall to fit and has to scroll', () => {
    // Six rows need 6 × 58 px; 200 px leaves the month scrolling inside the page.
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
    const scroll = mount({ swipe: 'vertical', initialDateKey: '2026-11-15', todayKey: '2026-11-15', selectedDate: '2026-11-15', weekStartsOn: 1 });
    expect(page().dataset.swipe).toBe('horizontal');
    pointer(scroll, 'pointerdown', 200, 180); pointer(scroll, 'pointermove', 201, 60); pointer(scroll, 'pointerup', 201, 40);
    expect(label).toHaveBeenLastCalledWith('2026年 11月');
    pointer(scroll, 'pointerdown', 260, 100); pointer(scroll, 'pointermove', 120, 102); pointer(scroll, 'pointerup', 100, 102);
    expect(label).toHaveBeenLastCalledWith('2026年 12月');
  });

  it('stays sideways by default', () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(540);
    const scroll = mount();
    expect(page().dataset.swipe).toBe('horizontal');
    pointer(scroll, 'pointerdown', 200, 420); pointer(scroll, 'pointermove', 202, 300); pointer(scroll, 'pointerup', 202, 280);
    expect(label).toHaveBeenLastCalledWith('2026年 2月');
  });
});

describe('follow-the-finger turning in paged mode (DP-265)', () => {
  // jsdom has no Web Animations: stand one in whose finish the test controls.
  type FakeAnimation = { keyframes: Keyframe[]; finished: Promise<void>; cancel: ReturnType<typeof vi.fn>; finish(): void };
  let animations: FakeAnimation[];
  beforeEach(() => {
    animations = [];
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(540);
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true, writable: true,
      value(keyframes: Keyframe[]) {
        let finish!: () => void;
        const finished = new Promise<void>(resolve => { finish = resolve; });
        const animation = { keyframes, finished, cancel: vi.fn(), finish };
        animations.push(animation);
        return animation;
      },
    });
  });
  afterEach(() => {
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
    delete (window as { matchMedia?: unknown }).matchMedia;
  });
  const track = () => container.querySelector<HTMLElement>('.cal-month-track')!;
  const peek = () => container.querySelector<HTMLElement>('.cal-month-peek');
  const transforms = (animation: FakeAnimation) => animation.keyframes.map(frame => frame.transform);
  async function finish(animation = animations[animations.length - 1]!) {
    await act(async () => { animation.finish(); await animation.finished; });
  }

  it('moves the page with the finger, shows the next month beside it, and finishes the turn', async () => {
    const scroll = mount();
    pointer(scroll, 'pointerdown', 300, 300);
    pointer(scroll, 'pointermove', 220, 302);
    expect(track().style.transform).toBe('translate3d(-80px, 0, 0)');
    // March waits to the right, drawn but out of reach of focus and readers.
    expect(peek()!.style.transform).toBe('translate3d(390px, 0, 0)');
    expect(peek()!.getAttribute('aria-hidden')).toBe('true');
    expect(peek()!.hasAttribute('inert')).toBe(true);
    expect(peek()!.querySelector('[data-date-key="2026-03-31"]')).not.toBeNull();
    expect(peek()!.querySelectorAll('[tabindex="0"]')).toHaveLength(0);
    expect(label).toHaveBeenLastCalledWith('2026年 2月');

    pointer(scroll, 'pointerup', 200, 302);
    expect(transforms(animations[0]!)).toEqual(['translate3d(-100px, 0, 0)', 'translate3d(-390px, 0, 0)']);
    expect(label).toHaveBeenLastCalledWith('2026年 2月');
    await finish();
    expect(label).toHaveBeenLastCalledWith('2026年 3月');
    expect(peek()).toBeNull();
    expect(animations[0]!.cancel).toHaveBeenCalled();
    expect(track().style.transform).toBe('');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('springs back to the same month when the drag is too short', async () => {
    const scroll = mount();
    pointer(scroll, 'pointerdown', 300, 300);
    pointer(scroll, 'pointermove', 330, 301);
    expect(peek()!.querySelector('[data-date-key="2026-01-31"]')).not.toBeNull();
    pointer(scroll, 'pointerup', 335, 301);
    expect(transforms(animations[0]!)).toEqual(['translate3d(35px, 0, 0)', 'translate3d(0px, 0, 0)']);
    await finish();
    expect(label).toHaveBeenLastCalledWith('2026年 2月');
    expect(peek()).toBeNull();
    expect(animations[0]!.cancel).toHaveBeenCalled();
  });

  it('follows the finger up and down when paging vertically', async () => {
    const scroll = mount({ swipe: 'vertical' });
    pointer(scroll, 'pointerdown', 200, 420);
    pointer(scroll, 'pointermove', 202, 340);
    expect(track().style.transform).toBe('translate3d(0, -80px, 0)');
    expect(peek()!.style.transform).toBe('translate3d(0, 540px, 0)');
    pointer(scroll, 'pointerup', 202, 330);
    await finish();
    expect(label).toHaveBeenLastCalledWith('2026年 3月');
  });

  it('slides the header arrows the same way', async () => {
    mount();
    act(() => handle.current!.page(-1));
    expect(peek()!.querySelector('[data-date-key="2026-01-31"]')).not.toBeNull();
    expect(transforms(animations[0]!)).toEqual(['translate3d(0px, 0, 0)', 'translate3d(390px, 0, 0)']);
    await finish();
    expect(label).toHaveBeenLastCalledWith('2026年 1月');
  });

  it('finishes a turn still under way when the next one starts', () => {
    const scroll = mount();
    act(() => handle.current!.page(1));
    pointer(scroll, 'pointerdown', 300, 300);
    expect(label).toHaveBeenLastCalledWith('2026年 3月');
    expect(peek()).toBeNull();
    act(() => handle.current!.page(1));
    act(() => handle.current!.page(1));
    expect(label).toHaveBeenLastCalledWith('2026年 5月');
  });

  it('measures the header-arrow turn along the paging direction now in use', async () => {
    mount({ swipe: 'vertical' });
    // The direction changes without a month change (a setting, or the month
    // no longer fitting): the arrows must place the next month sideways.
    mount({ swipe: 'horizontal' });
    act(() => handle.current!.page(1));
    expect(peek()!.style.transform).toBe('translate3d(390px, 0, 0)');
    expect(transforms(animations[0]!)).toEqual(['translate3d(0px, 0, 0)', 'translate3d(-390px, 0, 0)']);
    await finish();
    expect(label).toHaveBeenLastCalledWith('2026年 3月');
  });

  it('keeps a reverse turn asked for while the first one is still finishing', () => {
    mount();
    act(() => handle.current!.page(1));
    act(() => handle.current!.page(-1));
    expect(label).toHaveBeenLastCalledWith('2026年 2月');
    expect(peek()).toBeNull();
    // The first turn's held last frame is released, so the page sits where it should.
    expect(animations[0]!.cancel).toHaveBeenCalled();
    expect(track().style.transform).toBe('');
  });

  it('springs the page back when a second finger joins the drag', async () => {
    const scroll = mount();
    pointer(scroll, 'pointerdown', 300, 300);
    pointer(scroll, 'pointermove', 220, 302);
    pointer(scroll, 'pointerdown', 200, 400, false);
    expect(transforms(animations[0]!)).toEqual(['translate3d(-80px, 0, 0)', 'translate3d(0px, 0, 0)']);
    await finish();
    expect(peek()).toBeNull();
    expect(track().style.transform).toBe('');
    pointer(scroll, 'pointerup', 150, 302);
    expect(label).toHaveBeenLastCalledWith('2026年 2月');
  });

  it('just changes month without motion when 減少動態效果 is on', () => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: query.includes('reduce') }) });
    const scroll = mount();
    pointer(scroll, 'pointerdown', 300, 300);
    pointer(scroll, 'pointermove', 220, 302);
    expect(track().style.transform).toBe('');
    expect(peek()).toBeNull();
    pointer(scroll, 'pointerup', 200, 302);
    expect(label).toHaveBeenLastCalledWith('2026年 3月');
    act(() => handle.current!.page(1));
    expect(label).toHaveBeenLastCalledWith('2026年 4月');
    expect(animations).toHaveLength(0);
  });
});
