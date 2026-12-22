import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import {
  addDays,
  addMonths,
  buildMonthGrid,
  fromDateKey,
  monthGridWeekCount,
  startOfWeek,
  toDateKey,
  weeksBetween,
} from '../../domain/date';
import {
  allDayDisplaySegments,
  eventDisplaySegments,
  occurrencesConflict,
  type DisplaySegmentWindow,
} from '../../domain/displaySegments';
import { createZonedPartsReader, eventStartTimeInZone } from '../../domain/eventTime';
import { calendarColor } from '../../domain/calendars';
import { calendarTextColor } from '../../theme/calendarTextColor';
import { lunarCell } from '../../domain/lunar';
import type { OccurrenceWindow, ResolvedEventOccurrence } from '../../domain/recurrence';
import { stickerFontSize } from '../../domain/stickerGlyphs';
import type { Calendar, CalendarEvent, CalendarGridMode, Sticker } from '../../domain/types';
import { isDateKey } from '../../domain/validation';
import { prefersReducedMotion, smoothScrollBehavior } from '../../shell/motion';
import { cellChipBudget } from './monthCellLayout';
import type { MonthNavigation, MonthSwipe } from './monthNavigation';
import {
  centredMonthWindow, clampMonthDate, clampMonthWindowStart, monthWindowBounds,
  MONTH_SHIFT_WEEKS, MONTH_WINDOW_WEEKS,
} from './monthWindow';

/**
 * Continuously scrolling month grid, ported from the `data-month-scroll` block
 * of `日曆桌寵 Calendar Pet.dc.html`.
 *
 * The原檔 does not paginate month by month: it renders a rolling buffer of week
 * rows and extends it at either end while the user scrolls, deriving the header
 * label from whichever week sits at the top. DP-225 preserves that default and
 * adds the owner's optional single-month pages, sharing the same cell renderer.
 */

// DP-180: retain the original continuous grid, with a bounded rolling window.
const MIN_ROW_HEIGHT = 58;
const INITIAL_ROW_HEIGHT = 96;
const SCROLL_SETTLE_MS = 150;

/** Marks the second and later days of a cross-midnight event — DP-064. */
const CONTINUATION_LABEL = '續';

const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

export interface MonthViewHandle {
  scrollToToday(smooth: boolean): void;
  /** One screenful of weeks, or exactly one month in paged mode. */
  page(direction: 1 | -1): void;
  getVisibleDate(): string;
}

export interface MonthViewProps {
  ref?: RefObject<MonthViewHandle | null>;
  navigation?: MonthNavigation;
  /** Paged mode: which way a swipe turns the month (DP-261). */
  swipe?: MonthSwipe;
  weekStartsOn: 0 | 1;
  /** The one timezone this grid is drawn in — DP-064. */
  displayTimezone: string;
  calendarGridMode: CalendarGridMode;
  /**
   * Expands the visible calendars into occurrences for one window — DP-081.
   * The grid asks for exactly its bounded rendered window as the user pans.
   */
  resolveOccurrences(window: OccurrenceWindow): ResolvedEventOccurrence[];
  stickers: Sticker[];
  calendars: Calendar[];
  selectedDate: string;
  todayKey: string;
  /** Search opens a fresh calendar screen at this day, without focusing behind its sheet. */
  initialDateKey?: string;
  flashToday: boolean;
  onSelectDate(dateKey: string): void;
  /** Reports the month that the top of the viewport is currently showing. */
  onPeriodLabelChange(label: string): void;
}

export function MonthView(props: MonthViewProps) {
  return props.navigation === 'paged' ? <PagedMonthView {...props} /> : <ContinuousMonthView {...props} />;
}

function ContinuousMonthView({
  ref,
  weekStartsOn,
  displayTimezone,
  calendarGridMode,
  resolveOccurrences,
  stickers,
  calendars,
  selectedDate,
  todayKey,
  initialDateKey = todayKey,
  flashToday,
  onSelectDate,
  onPeriodLabelChange,
}: MonthViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // Search can seed a distant day; all other mounts start at display-zone today.
  const [bufferStart, setBufferStart] = useState(() => centredMonthWindow(fromDateKey(initialDateKey), weekStartsOn));
  const [rowHeight, setRowHeight] = useState(INITIAL_ROW_HEIGHT);
  const rowHeightRef = useRef(INITIAL_ROW_HEIGHT);
  const [visibleMonth, setVisibleMonth] = useState(() => fromDateKey(initialDateKey));
  const weeksShown = monthGridWeekCount(visibleMonth, weekStartsOn, calendarGridMode);
  const labelRef = useRef('');
  // A logical top week + intra-row fraction survives both trimming and resize.
  const pendingAnchor = useRef<{ date: Date; fraction: number } | null>(null);
  const measured = useRef(false);
  const initialised = useRef(false);
  const scrolling = useRef(false);
  const touching = useRef(false);
  const settleTimer = useRef<number | null>(null);
  const measureRef = useRef<(() => void) | null>(null);
  const compensatedTop = useRef<number | null>(null);

  const settleAfterScroll = useCallback(() => {
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    settleTimer.current = null;
    if (touching.current) return;
    settleTimer.current = window.setTimeout(() => {
      settleTimer.current = null;
      scrolling.current = false;
      measureRef.current?.();
    }, SCROLL_SETTLE_MS);
  }, []);

  const markScrolling = useCallback(() => {
    compensatedTop.current = null;
    if (calendarGridMode !== 'adaptive') return;
    scrolling.current = true;
    settleAfterScroll();
  }, [calendarGridMode, settleAfterScroll]);

  useEffect(() => () => {
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
  }, []);

  const gridStart = useMemo(
    () => clampMonthWindowStart(bufferStart, weekStartsOn),
    [bufferStart, weekStartsOn],
  );
  // Date keys are zero-padded `YYYY-MM-DD`, so string order is date order.
  const { startDate: firstKey, endDate: lastKey } = monthWindowBounds(gridStart);
  const inBuffer = useCallback(
    (key: string) => key >= firstKey && key <= lastKey,
    [firstKey, lastKey],
  );

  // The same buffer bounds the occurrence expansion and the segment window:
  // the grid never asks for an occurrence it cannot draw — DP-081.
  const occurrences = useMemo(
    () => resolveOccurrences({ startDate: firstKey, endDate: lastKey }),
    [resolveOccurrences, firstKey, lastKey],
  );

  const eventsByDate = useMemo(
    // Windowed to the rendered buffer: an event longer than it is clipped to
    // what this grid can draw rather than cut into every day it spans, and a
    // span past `MAX_SEGMENT_DAYS` stays a drawable event instead of throwing.
    () =>
      groupEventsByDate(occurrences, displayTimezone, {
        startDateKey: firstKey,
        endDateKey: lastKey,
      }),
    [displayTimezone, occurrences, firstKey, lastKey],
  );
  const stickersByDate = useMemo(() => groupStickersByDate(stickers), [stickers]);

  // Roving tabindex — DP-069. The buffer holds hundreds of day cells and shifts
  // as the user scrolls, so leaving every cell in the tab order put the bottom
  // tab bar 382 Tab presses away. Exactly one cell is tabbable; the arrow keys
  // move between days from there.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  /** A ref, not state: this only drives a DOM call, never what is rendered. */
  const pendingFocus = useRef<{ key: string; preventScroll: boolean } | null>(null);

  const readAnchor = useCallback(() => {
    const position = (scrollRef.current?.scrollTop ?? 0) / rowHeightRef.current;
    const week = Math.floor(position);
    return { date: addDays(gridStart, week * 7), fraction: position - week };
  }, [gridStart]);

  const reportVisibleMonth = useCallback((middle: Date) => {
    const label = `${middle.getFullYear()}年 ${middle.getMonth() + 1}月`;
    if (label === labelRef.current) return;
    labelRef.current = label;
    setVisibleMonth((current) =>
      current.getFullYear() === middle.getFullYear() && current.getMonth() === middle.getMonth()
        ? current
        : new Date(middle.getFullYear(), middle.getMonth(), 1),
    );
    onPeriodLabelChange(label);
  }, [onPeriodLabelChange]);

  const moveWindow = useCallback((start: Date, anchor = readAnchor()) => {
    const next = clampMonthWindowStart(start, weekStartsOn);
    if (next.getTime() === gridStart.getTime()) return;
    pendingAnchor.current = anchor;
    const bounds = monthWindowBounds(next);
    const retained = (key: string) => key >= bounds.startDate && key <= bounds.endDate;
    const active = document.activeElement as HTMLElement | null;
    const focused = active && scrollRef.current?.contains(active) ? active.dataset.dateKey : undefined;
    if ((focused && !retained(focused)) || !retained(focusKey ?? selectedDate)) {
      // The first fully visible row is safe even when the previous top is partial.
      const visible = toDateKey(clampMonthDate(addDays(anchor.date, anchor.fraction > 0 ? 7 : 0)));
      setFocusKey(visible);
      if (focused && !retained(focused)) pendingFocus.current = { key: visible, preventScroll: true };
    }
    setBufferStart(next);
  }, [focusKey, gridStart, readAnchor, selectedDate, weekStartsOn]);

  const scrollToToday = useCallback(
    (smooth: boolean) => {
      const element = scrollRef.current;
      if (!element) return;
      // `todayKey` is already read in the display zone by the screen. Reading
      // the device clock here instead scrolled to a different day than the one
      // the grid had highlighted — DP-064.
      const date = startOfWeek(fromDateKey(todayKey), weekStartsOn);
      if (!inBuffer(todayKey)) {
        // Recentring can land at the same pixel offset and emit no scroll.
        // Publish its top-row month before applying compensation geometry.
        reportVisibleMonth(clampMonthDate(addDays(date, 3)));
        moveWindow(centredMonthWindow(date, weekStartsOn), { date, fraction: 0 });
      } else {
        const index = weeksBetween(gridStart, date);
        if (smooth) markScrolling();
        element.scrollTo({ top: Math.max(0, index * rowHeight), behavior: smooth ? smoothScrollBehavior() : 'auto' });
      }
    },
    [gridStart, inBuffer, markScrolling, moveWindow, reportVisibleMonth, rowHeight, todayKey, weekStartsOn],
  );

  useImperativeHandle(
    ref,
    () => ({
      getVisibleDate: () => {
        const index = Math.round((scrollRef.current?.scrollTop ?? 0) / rowHeightRef.current);
        return toDateKey(clampMonthDate(addDays(gridStart, index * 7 + 3)));
      },
      scrollToToday: (smooth: boolean) => scrollToToday(smooth),
      page: (direction: 1 | -1) => {
        const element = scrollRef.current;
        markScrolling();
        element?.scrollBy({
          top: direction * (element.clientHeight || rowHeight * weeksShown),
          behavior: smoothScrollBehavior(),
        });
      },
    }),
    [gridStart, markScrolling, rowHeight, scrollToToday, weeksShown],
  );

  // Fixed mode shows six rows. Adaptive mode follows the 4-6 rows required by
  // the month currently at the top, while preserving that top week when the
  // row height changes.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;

    const measure = () => {
      // Changing every row's height during a pan/fling changes its pixel
      // trajectory. Keep geometry steady until input and momentum have ended.
      if (calendarGridMode === 'adaptive' && scrolling.current) return;
      if (element.clientHeight <= 0) return;
      const next = Math.max(MIN_ROW_HEIGHT, Math.floor(element.clientHeight / weeksShown));
      measured.current = true;
      if (rowHeightRef.current === next) return;
      pendingAnchor.current ??= readAnchor();
      rowHeightRef.current = next;
      setRowHeight(next);
    };

    measureRef.current = measure;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (measureRef.current === measure) measureRef.current = null;
    };
  }, [calendarGridMode, readAnchor, weeksShown]);

  // Land on today once the real row height is known.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    // Wait for the DOM height to match the measurement; writing before that
    // commit can clamp scrollTop against the old (shorter) scrollHeight.
    if (!element || rowHeight !== rowHeightRef.current) return;
    const firstPosition = !initialised.current && measured.current;
    if (firstPosition) {
      initialised.current = true;
      pendingAnchor.current = { date: startOfWeek(fromDateKey(initialDateKey), weekStartsOn), fraction: 0 };
    }
    const anchor = pendingAnchor.current;
    if (anchor) {
      element.scrollTop = Math.max(0, (weeksBetween(gridStart, anchor.date) + anchor.fraction) * rowHeight);
      // A native pixel-rounded compensation is not fresh navigation. Near a
      // half-row month boundary, treating it as input can flip 4/5/6 forever.
      if (!firstPosition) compensatedTop.current = element.scrollTop;
      pendingAnchor.current = null;
    }
  });

  const handleScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element || pendingAnchor.current) return;
    if (compensatedTop.current !== null) {
      const expected = compensatedTop.current;
      if (Math.abs(element.scrollTop - expected) <= 1) return;
      compensatedTop.current = null;
    }
    markScrolling();

    const index = Math.round(element.scrollTop / rowHeight);
    // The原檔 labels the buffer by its middle day, so a row straddling two
    // months reads as the month that owns most of it.
    const middle = clampMonthDate(addDays(gridStart, index * 7 + 3));
    reportVisibleMonth(middle);

    if (index < 4) {
      moveWindow(addDays(gridStart, -MONTH_SHIFT_WEEKS * 7));
    } else if (index > MONTH_WINDOW_WEEKS - 8) {
      moveWindow(addDays(gridStart, MONTH_SHIFT_WEEKS * 7));
    }
  }, [gridStart, markScrolling, moveWindow, reportVisibleMonth, rowHeight]);

  const weekdayHead = useMemo(
    () =>
      Array.from({ length: 7 }, (_, offset) => {
        const weekday = (weekStartsOn + offset) % 7;
        return {
          label: WEEKDAY_LABELS[weekday] ?? '',
          isWeekend: weekday === 0 || weekday === 6,
        };
      }),
    [weekStartsOn],
  );

  /**
   * The single tabbable cell: wherever the keyboard left off, else the selected
   * day, else today. Falling back keeps a tab stop in the grid even when the
   * selection sits outside the rendered buffer.
   */
  const preferredKey = focusKey ?? selectedDate;
  const activeKey = inBuffer(preferredKey)
    ? preferredKey
    : inBuffer(todayKey)
      ? todayKey
      : firstKey;

  /**
   * Moves the rolling window so `key` has a cell to focus. Called from the
   * key handler rather than from the effect below, so the effect stays a pure
   * DOM side effect with no state updates of its own.
   */
  const ensureInBuffer = useCallback(
    (key: string) => {
      if (key < firstKey) {
        moveWindow(addDays(gridStart, -MONTH_SHIFT_WEEKS * 7));
      } else if (key > lastKey) {
        moveWindow(addDays(gridStart, MONTH_SHIFT_WEEKS * 7));
      }
    },
    [firstKey, gridStart, lastKey, moveWindow],
  );

  // Focus follows the key once its cell exists. The buffer bounds are
  // A layout effect runs after both the window and its measured row height
  // commit, so focus never races the scroll compensation.
  useLayoutEffect(() => {
    const request = pendingFocus.current;
    if (!request || rowHeight !== rowHeightRef.current) return;

    const cell = scrollRef.current?.querySelector<HTMLButtonElement>(`[data-date-key="${request.key}"]`);
    if (!cell) return;

    cell.focus({ preventScroll: request.preventScroll });
    pendingFocus.current = null;
  });

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const from = (event.target as HTMLElement).dataset?.dateKey;
      if (!from || event.altKey || event.ctrlKey || event.metaKey) return;

      const next = dateAfterKey(from, event.key, weekStartsOn);
      if (next === null) return;

      // Arrow keys would otherwise scroll the buffer out from under the focus.
      event.preventDefault();
      if (!isDateKey(next)) return;
      ensureInBuffer(next);
      setFocusKey(next);
      pendingFocus.current = { key: next, preventScroll: false };
    },
    [ensureInBuffer, weekStartsOn],
  );

  const weeks = useMemo(
    () =>
    Array.from({ length: MONTH_WINDOW_WEEKS }, (_, week) =>
      Array.from({ length: 7 }, (_, day) => makeMonthCell(addDays(gridStart, week * 7 + day), eventsByDate, stickersByDate)),
    ),
    [eventsByDate, gridStart, stickersByDate],
  );

  return (
    <div className="cal-view-pane">
      <div className="cal-weekhead">
        {weekdayHead.map((head, index) => (
          <div key={index} style={{ color: head.isWeekend ? 'var(--accent-text)' : 'var(--muted)' }}>
            {head.label}
          </div>
        ))}
      </div>
      <div
        className="cal-month-scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={markScrolling}
        onTouchStart={() => {
          touching.current = true;
          markScrolling();
        }}
        onTouchEnd={(event) => {
          touching.current = event.touches.length > 0;
          if (scrolling.current) settleAfterScroll();
        }}
        onTouchCancel={() => {
          touching.current = false;
          if (scrolling.current) settleAfterScroll();
        }}
        onKeyDown={handleKeyDown}
      >
        <MonthRows weeks={weeks} rowHeight={rowHeight} todayKey={todayKey} selectedDate={selectedDate}
          calendars={calendars} flashToday={flashToday} onSelectDate={onSelectDate} setFocusKey={setFocusKey} activeKey={activeKey} />
      </div>
    </div>
  );
}

/** The cells of one month page, shared by the shown month and the one peeking in. */
function useMonthWeeks(month: Date, { weekStartsOn, calendarGridMode, resolveOccurrences, displayTimezone, stickers }:
  Pick<MonthViewProps, 'weekStartsOn' | 'calendarGridMode' | 'resolveOccurrences' | 'displayTimezone' | 'stickers'>) {
  const dates = useMemo(() => buildMonthGrid(month, weekStartsOn, calendarGridMode), [month, weekStartsOn, calendarGridMode]);
  const rowCount = dates.length / 7;
  const firstKey = toDateKey(clampMonthDate(dates[0]!));
  const lastKey = toDateKey(clampMonthDate(dates[dates.length - 1]!));
  const occurrences = useMemo(() => resolveOccurrences({ startDate: firstKey, endDate: lastKey }), [resolveOccurrences, firstKey, lastKey]);
  const eventsByDate = useMemo(() => groupEventsByDate(occurrences, displayTimezone, { startDateKey: firstKey, endDateKey: lastKey }), [occurrences, displayTimezone, firstKey, lastKey]);
  const stickersByDate = useMemo(() => groupStickersByDate(stickers), [stickers]);
  const weeks = useMemo(() => Array.from({ length: rowCount }, (_, week) =>
    dates.slice(week * 7, week * 7 + 7).map(date => makeMonthCell(date, eventsByDate, stickersByDate))),
  [dates, rowCount, eventsByDate, stickersByDate]);
  return { dates, rowCount, firstKey, lastKey, weeks };
}

// DP-265: the page follows the finger, then finishes the turn or springs back.
const SLIDE_EASING = 'cubic-bezier(0.22, 0.8, 0.24, 1)';
const translate = (axis: MonthSwipe, offset: number) => axis === 'vertical' ? `translate3d(0, ${offset}px, 0)` : `translate3d(${offset}px, 0, 0)`;
const noop = () => {};

/** The neighbouring month while a turn is under way: drawn, never focusable. */
function PeekMonth({ month, height, style, ...props }: Pick<MonthViewProps, 'weekStartsOn' | 'calendarGridMode' | 'resolveOccurrences' | 'displayTimezone' | 'stickers' | 'calendars' | 'todayKey' | 'selectedDate'> & {
  month: Date; height: number; style: CSSProperties }) {
  const { weeks, rowCount } = useMonthWeeks(month, props);
  return (
    <div className="cal-month-peek" aria-hidden="true" inert style={style}>
      <MonthRows weeks={weeks} rowHeight={Math.max(MIN_ROW_HEIGHT, Math.floor(height / rowCount))} todayKey={props.todayKey}
        selectedDate={props.selectedDate} calendars={props.calendars} flashToday={false} onSelectDate={noop} setFocusKey={noop}
        activeKey="" outsideOf={toDateKey(month).slice(0, 7)} />
    </div>
  );
}

/** A discrete month owns its geometry; scrolling inside it never changes month. */
function PagedMonthView({ ref, swipe = 'horizontal', weekStartsOn, displayTimezone, calendarGridMode, resolveOccurrences, stickers, calendars,
  selectedDate, todayKey, initialDateKey = todayKey, flashToday, onSelectDate, onPeriodLabelChange }: MonthViewProps) {
  const [month, setMonth] = useState(() => monthOf(fromDateKey(initialDateKey)));
  const [rowHeight, setRowHeight] = useState(INITIAL_ROW_HEIGHT);
  const rowHeightRef = useRef(INITIAL_ROW_HEIGHT);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<string | null>(null);
  const pendingToday = useRef<string | null>(null);
  // `across`: the finger has moved more against the paging axis than along it.
  // `dragging`: the page is following the finger (DP-265), with `dir` peeking in.
  const gesture = useRef<{ id: number; x: number; y: number; across: boolean; motion: boolean; dragging: boolean; dir: 1 | -1 | 0; offset: number } | null>(null);
  // Whether the whole month fits without scrolling. A vertical swipe can only
  // turn the page when there is nothing to scroll (DP-261).
  const [fits, setFits] = useState(true);
  const suppressClickUntil = useRef(0);
  // The neighbouring month drawn next to this one while a turn is under way.
  // Geometry is read when the turn starts, in the event handler, not while rendering.
  const [peek, setPeek] = useState<{ dir: 1 | -1; top: number; size: number; height: number } | null>(null);
  const slide = useRef<{ animation: Animation; done(): void } | null>(null);
  const holding = useRef<Animation | null>(null);
  const pendingPage = useRef<1 | -1 | null>(null);
  const monthRef = useRef(month);
  const { dates, rowCount, firstKey, lastKey, weeks } = useMonthWeeks(month, { weekStartsOn, calendarGridMode, resolveOccurrences, displayTimezone, stickers });

  const showMonth = useCallback((date: Date, keyboardKey?: string) => {
    const next = monthOf(clampMonthDate(date));
    // The latest month asked for, which can be ahead of this render while a
    // turn is being finished: a reverse request right after must still count.
    const changing = next.getTime() !== monthRef.current.getTime();
    const active = document.activeElement as HTMLElement | null;
    const from = active && scrollRef.current?.contains(active) ? active.dataset.dateKey : undefined;
    const fromDate = from ? fromDateKey(from) : null;
    const key = keyboardKey ?? (changing && fromDate
      ? toDateKey(clampMonthDate(addMonths(fromDate, (next.getFullYear() - fromDate.getFullYear()) * 12 + next.getMonth() - fromDate.getMonth())))
      : null);
    if (key) { pendingFocus.current = key; setFocusKey(key); }
    else if (changing) setFocusKey(null);
    if (changing) { monthRef.current = next; setMonth(next); }
  }, []);

  // A month too tall for the screen scrolls up and down inside the page, so
  // there a vertical swipe would fight the scroll: turn pages sideways instead.
  const axis: MonthSwipe = swipe === 'vertical' && fits ? 'vertical' : 'horizontal';
  const extent = () => (axis === 'vertical' ? scrollRef.current?.clientHeight : scrollRef.current?.clientWidth) ?? 0;
  // Turning with motion needs an engine that animates and someone who wants it;
  // otherwise (減少動態效果, or no Web Animations) the month just changes.
  const canSlide = () => typeof trackRef.current?.animate === 'function' && extent() > 0 && !prefersReducedMotion();
  const openPeek = (dir: 1 | -1) => setPeek({ dir, top: scrollRef.current?.scrollTop ?? 0, size: extent(), height: scrollRef.current?.clientHeight ?? 0 });

  /** Ends a turn still under way at once, as if its animation had finished. */
  const settle = () => {
    const running = slide.current;
    if (!running) return;
    slide.current = null;
    running.done();
  };

  /** Animates the page from `from` to the next month, or back to where it was. */
  const slideTo = (dir: 1 | -1, from: number, complete: boolean) => {
    const track = trackRef.current!;
    const size = extent();
    const target = addMonths(monthRef.current, dir);
    const duration = complete ? Math.max(140, Math.round(260 * (1 - Math.min(1, Math.abs(from) / size)))) : 180;
    const animation = track.animate([{ transform: translate(axis, from) }, { transform: translate(axis, complete ? -dir * size : 0) }],
      { duration, easing: complete ? SLIDE_EASING : 'ease-out', fill: 'forwards' });
    track.style.transform = '';
    const done = () => {
      if (complete) {
        // The finished frame holds until the new month renders in its place.
        holding.current = animation;
        showMonth(target);
      } else {
        animation.cancel();
      }
      setPeek(null);
    };
    slide.current = { animation, done };
    animation.finished.then(() => { if (slide.current?.animation === animation) settle(); }, noop);
  };

  useImperativeHandle(ref, () => ({
    page: direction => {
      const sliding = slide.current !== null;
      settle();
      if (sliding || !canSlide()) { showMonth(addMonths(monthRef.current, direction)); return; }
      pendingPage.current = direction;
      openPeek(direction);
    },
    getVisibleDate: () => toDateKey(addDays(month, 3)),
    scrollToToday: () => {
      settle();
      pendingToday.current = todayKey;
      setFocusKey(null);
      monthRef.current = monthOf(fromDateKey(todayKey));
      setMonth(monthRef.current);
    },
  // `axis` too: the arrows measure the page along the current paging direction,
  // which flips to sideways when the month stops fitting (rotation, resize).
  }), [month, showMonth, todayKey, axis]); // eslint-disable-line react-hooks/exhaustive-deps -- settle/canSlide read refs only

  // A header arrow turns the page once the neighbouring month is drawn.
  useLayoutEffect(() => {
    const dir = pendingPage.current;
    if (!peek || dir === null) return;
    pendingPage.current = null;
    slideTo(dir, 0, true);
  }, [peek]); // eslint-disable-line react-hooks/exhaustive-deps -- slideTo reads refs and the current month

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => {
      if (element.clientHeight <= 0) return;
      const next = Math.max(MIN_ROW_HEIGHT, Math.floor(element.clientHeight / rowCount));
      rowHeightRef.current = next;
      setRowHeight(next);
      setFits(Math.floor(element.clientHeight / rowCount) >= MIN_ROW_HEIGHT);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [rowCount]);

  useLayoutEffect(() => {
    // The turn's last frame gives way to the page now drawn, before paint. Not
    // keyed on the month: a turn undone at once (next, then back) ends on the
    // same month.
    if (peek || !holding.current) return;
    holding.current.cancel();
    holding.current = null;
  }, [peek, month]);

  useLayoutEffect(() => {
    monthRef.current = month;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    onPeriodLabelChange(`${month.getFullYear()}年 ${month.getMonth() + 1}月`);
  }, [month, onPeriodLabelChange]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || rowHeight !== rowHeightRef.current) return;
    const reveal = (key: string) => {
      if (element.clientHeight <= 0) return;
      const index = dates.findIndex(date => toDateKey(date) === key);
      if (index < 0) return;
      const top = Math.floor(index / 7) * rowHeight;
      if (top < element.scrollTop) element.scrollTop = top;
      else if (top + rowHeight > element.scrollTop + element.clientHeight) element.scrollTop = top + rowHeight - element.clientHeight;
    };
    if (pendingToday.current) {
      reveal(pendingToday.current);
      pendingToday.current = null;
    }
    if (pendingFocus.current) {
      const cell = element.querySelector<HTMLButtonElement>(`[data-date-key="${pendingFocus.current}"]`);
      if (cell) { cell.focus({ preventScroll: true }); reveal(pendingFocus.current); pendingFocus.current = null; }
    }
  });

  const inMonth = (key: string) => key.slice(0, 7) === toDateKey(month).slice(0, 7);
  const activeKey = focusKey && focusKey >= firstKey && focusKey <= lastKey ? focusKey
    : inMonth(selectedDate) ? selectedDate : inMonth(todayKey) ? todayKey : toDateKey(month);
  const along = (event: { clientX: number; clientY: number }, start: { x: number; y: number }) => axis === 'vertical' ? event.clientY - start.y : event.clientX - start.x;
  const acrossOf = (event: { clientX: number; clientY: number }, start: { x: number; y: number }) => Math.abs(axis === 'vertical' ? event.clientX - start.x : event.clientY - start.y);

  return (
    <div className="cal-view-pane">
      <div className="cal-weekhead">
        {Array.from({ length: 7 }, (_, offset) => {
          const day = (weekStartsOn + offset) % 7;
          return <div key={day} style={{ color: day === 0 || day === 6 ? 'var(--accent-text)' : 'var(--muted)' }}>{WEEKDAY_LABELS[day]}</div>;
        })}
      </div>
      <div className="cal-month-scroll cal-month-paged" ref={scrollRef} data-swipe={axis} data-sliding={peek ? 'true' : undefined}
        onKeyDown={event => {
          const from = (event.target as HTMLElement).dataset.dateKey;
          if (!from || event.altKey || event.ctrlKey || event.metaKey) return;
          const next = dateAfterKey(from, event.key, weekStartsOn);
          if (next === null) return;
          event.preventDefault();
          settle();
          if (isDateKey(next)) showMonth(fromDateKey(next), next);
        }}
        onPointerDown={event => {
          suppressClickUntil.current = 0;
          // A second finger ends the drag: spring the page back before letting go of it.
          const active = gesture.current;
          if (active?.dragging && active.dir !== 0) slideTo(active.dir, active.offset, false);
          if (event.pointerType === 'touch' && event.isPrimary) settle();
          gesture.current = event.pointerType === 'touch' && event.isPrimary
            ? { id: event.pointerId, x: event.clientX, y: event.clientY, across: false, motion: canSlide(), dragging: false, dir: 0, offset: 0 } : null;
        }}
        onPointerMove={event => {
          const start = gesture.current;
          if (!start || start.id !== event.pointerId) return;
          const offset = along(event, start);
          const across = acrossOf(event, start);
          if (!start.dragging && across > 12 && across > Math.abs(offset)) start.across = true;
          if (start.across || !start.motion) return;
          if (!start.dragging && Math.abs(offset) > 12 && Math.abs(offset) > across * 1.2) start.dragging = true;
          if (!start.dragging) return;
          // Up or left brings in the next month; down or right the previous one.
          const dir = offset < 0 ? 1 : -1;
          if (dir !== start.dir) { start.dir = dir; openPeek(dir); }
          start.offset = offset;
          trackRef.current!.style.transform = translate(axis, offset);
        }}
        onPointerCancel={() => {
          const start = gesture.current;
          gesture.current = null;
          if (start?.dragging && start.dir !== 0) slideTo(start.dir, start.offset, false);
        }}
        onPointerUp={event => {
          const start = gesture.current;
          gesture.current = null;
          if (!start || start.id !== event.pointerId || start.across) return;
          const offset = along(event, start);
          const across = acrossOf(event, start);
          const turned = Math.abs(offset) > 12 && Math.abs(offset) > across * 1.2;
          if (turned) suppressClickUntil.current = performance.now() + 500;
          const dir = offset < 0 ? 1 : -1;
          const complete = turned && Math.abs(offset) >= 50;
          if (start.dragging && start.dir !== 0) {
            // A turn towards the month that is not the one drawn just jumps there.
            if (complete && dir !== start.dir) { trackRef.current!.style.transform = ''; setPeek(null); showMonth(addMonths(month, dir)); return; }
            slideTo(start.dir, offset, complete);
            return;
          }
          if (complete) showMonth(addMonths(month, dir));
        }}
        onClickCapture={event => {
          if (event.detail !== 0 && performance.now() < suppressClickUntil.current) {
            event.preventDefault(); event.stopPropagation(); suppressClickUntil.current = 0;
          }
        }}>
        <div className="cal-month-track" ref={trackRef}>
          <MonthRows weeks={weeks} rowHeight={rowHeight} todayKey={todayKey} selectedDate={selectedDate}
            calendars={calendars} flashToday={flashToday} onSelectDate={onSelectDate} setFocusKey={setFocusKey} activeKey={activeKey} outsideOf={toDateKey(month).slice(0, 7)} />
          {peek && <PeekMonth month={addMonths(month, peek.dir)} height={peek.height}
            weekStartsOn={weekStartsOn} calendarGridMode={calendarGridMode} resolveOccurrences={resolveOccurrences} displayTimezone={displayTimezone}
            stickers={stickers} calendars={calendars} todayKey={todayKey} selectedDate={selectedDate}
            style={{ top: axis === 'vertical' ? 0 : peek.top, transform: translate(axis, peek.dir * peek.size) }} />}
        </div>
      </div>
    </div>
  );
}

function monthOf(date: Date): Date { return new Date(date.getFullYear(), date.getMonth(), 1); }

function dateAfterKey(from: string, key: string, weekStartsOn: 0 | 1): string | null {
  const date = fromDateKey(from);
  const offset = (date.getDay() - weekStartsOn + 7) % 7;
  switch (key) {
    case 'ArrowLeft': return toDateKey(addDays(date, -1));
    case 'ArrowRight': return toDateKey(addDays(date, 1));
    case 'ArrowUp': return toDateKey(addDays(date, -7));
    case 'ArrowDown': return toDateKey(addDays(date, 7));
    case 'Home': return toDateKey(addDays(date, -offset));
    case 'End': return toDateKey(addDays(date, 6 - offset));
    case 'PageUp': return toDateKey(addMonths(date, -1));
    case 'PageDown': return toDateKey(addMonths(date, 1));
    default: return null;
  }
}

function makeMonthCell(date: Date, eventsByDate: Map<string, MonthCellEntry[]>, stickersByDate: Map<string, Sticker[]>) {
  const key = toDateKey(date);
  const dayEvents = eventsByDate.get(key) ?? [];
  const supported = date.getFullYear() >= 100 && date.getFullYear() <= 9999;
  return {
    key, date, dayEvents, dayStickers: stickersByDate.get(key) ?? [],
    isFirstOfMonth: date.getDate() === 1,
    isZebra: (date.getFullYear() * 12 + date.getMonth()) % 2 === 1,
    supported, lunar: supported ? lunarCell(date) : { text: '', isFestival: false },
    hasConflict: hasOverlap(dayEvents),
  };
}

interface MonthRowsProps {
  weeks: ReturnType<typeof makeMonthCell>[][];
  rowHeight: number; todayKey: string; selectedDate: string; calendars: Calendar[];
  flashToday: boolean; onSelectDate(key: string): void; setFocusKey(key: string): void; activeKey: string;
  /**
   * Paged mode only: the shown month as `YYYY-MM`. Days of the months before
   * and after are drawn as other-month days (DP-257) and the alternating-month
   * zebra is off, since a page holds one month. Continuous mode omits it.
   */
  outsideOf?: string;
}

/** Both navigation modes draw exactly the same canonical day content. */
function MonthRows({ weeks, rowHeight, todayKey, selectedDate, calendars, flashToday, onSelectDate, setFocusKey, activeKey, outsideOf }: MonthRowsProps) {
  return (<>{weeks.map((cells) => (
          <div className="cal-week-row" key={cells[0]!.key} style={{ height: `${rowHeight}px` }}>
            {cells.map((cell) => {
              const isToday = cell.key === todayKey;
              const isSelected = cell.key === selectedDate;
              const isOutside = outsideOf !== undefined && cell.key.slice(0, 7) !== outsideOf;
              const { shown, hidden } = cellChipBudget(
                rowHeight,
                cell.dayEvents.length,
                cell.dayStickers.length > 0 ? stickerFontSize(cell.dayStickers.length) : null,
              );
              return (
                <button
                  className="cal-cell"
                  key={cell.key}
                  type="button"
                  disabled={!cell.supported}
                  data-date-key={cell.key}
                  tabIndex={cell.key === activeKey ? 0 : -1}
                  onClick={() => onSelectDate(cell.key)}
                  onFocus={() => setFocusKey(cell.key)}
                  aria-pressed={isSelected}
                  aria-label={`${cell.key}，${cell.dayEvents.length} 個行程`}
                  data-outside={isOutside || undefined}
                  style={{ background: cellBackground(isToday, isSelected, outsideOf === undefined && cell.isZebra, isOutside) }}
                >
                  <div
                    className="cal-cell-day"
                    style={{
                      // Other-month days use the secondary text token, which
                      // clears AA on --surface-2 in every theme (textContrast).
                      color: isToday
                        ? 'var(--today-fg)'
                        : isSelected
                          ? 'var(--accent-text)'
                          : isOutside
                            ? 'var(--muted)'
                            : cell.isFirstOfMonth
                              ? 'var(--accent-text)'
                              : 'var(--fg)',
                      fontWeight: isToday || isSelected || (cell.isFirstOfMonth && !isOutside) ? 800 : 500,
                    }}
                  >
                    {cell.isFirstOfMonth ? `${cell.date.getMonth() + 1}月` : cell.date.getDate()}
                  </div>
                  <div
                    className="cal-cell-lunar"
                    style={{
                      // Separate text tokens clear every cell background;
                      // the原檔's accent still supplies fills and outlines.
                      color: cell.lunar.isFestival ? 'var(--accent-text)' : 'var(--lunar-muted)',
                      fontWeight: cell.lunar.isFestival ? 800 : 600,
                    }}
                  >
                    {cell.lunar.text}
                  </div>
                  {isToday && flashToday && <div className="cal-cell-flash" aria-hidden="true" />}
                  {cell.hasConflict && <div className="cal-cell-conflict" aria-hidden="true" />}
                  {cell.dayEvents.slice(0, shown).map((entry) => (
                    <div
                      className="cal-cell-event"
                      // A cross-midnight event has one entry per day, so the
                      // event id alone is not unique across the grid.
                      key={`${entry.key}:${entry.isContinuation ? 'cont' : 'start'}`}
                      // The clock stays in the tooltip and the order; the day
                      // sheet carries the full times (DP-165).
                      title={entry.time ? `${entry.time} ${entry.event.title}` : entry.event.title}
                      style={{
                        background: calendarColor(calendars, entry.event.calendarId),
                        color: calendarTextColor(calendarColor(calendars, entry.event.calendarId)),
                      }}
                    >
                      {chipLabel(entry)}
                    </div>
                  ))}
                  {hidden > 0 && <div className="cal-cell-more">+{hidden}</div>}
                  {cell.dayStickers.length > 0 && (
                    // `margin-top:auto` in CSS pins the row to the bottom of
                    // the cell, as in the原檔, whatever else the cell holds.
                    <div
                      className="cal-cell-stickers"
                      style={{ fontSize: `${stickerFontSize(cell.dayStickers.length)}px` }}
                    >
                      {cell.dayStickers.map((sticker) => (
                        <span key={sticker.id}>{sticker.glyph}</span>
                      ))}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        ))}</>);
}

/**
 * A chip shows the title, not the clock — DP-165.
 *
 * The原檔 drew `10:00 團隊週會`. A phone cell is about 50px wide, so at 8.5px the
 * clock alone filled it and every chip read `10:00 …`. The cell's job is the
 * date, how many and which; the day sheet a tap opens lists the times in full.
 * A later day of a spanning event keeps its `續`, because without it the chip
 * would look like a separate event starting that day.
 */
function chipLabel(entry: MonthCellEntry): string {
  return entry.isContinuation ? `${CONTINUATION_LABEL} ${entry.event.title}` : entry.event.title;
}

function cellBackground(isToday: boolean, isSelected: boolean, isZebra: boolean, isOutside = false): string {
  if (isToday) return 'var(--today-bg)';
  // An other-month day in paged mode (DP-257) takes the selected fill: an
  // opaque, already-audited background for both --muted and --lunar-muted.
  if (isSelected || isOutside) return 'var(--surface-2)';
  return isZebra ? 'rgba(130,130,130,0.06)' : 'transparent';
}

/** One row inside a cell: an event, plus whether this day continues it. */
export interface MonthCellEntry {
  event: CalendarEvent;
  /** The occurrence's identity, shared by both halves of a cross-midnight event. */
  key: string;
  isContinuation: boolean;
  /** Clock label for this day, or `''` for an all-day event. */
  time: string;
}

/**
 * Places events on the days they visibly occupy — DP-064.
 *
 * A timed event is cut into display segments, so a 23:00–隔天 14:00 event
 * appears on both days instead of vanishing from the second one. The segments
 * share the occurrence key, which is what the conflict check and any count
 * deduplicate on.
 */
function groupEventsByDate(
  occurrences: ResolvedEventOccurrence[],
  displayTimezone: string,
  window: DisplaySegmentWindow,
): Map<string, MonthCellEntry[]> {
  const map = new Map<string, MonthCellEntry[]>();
  // DP-182: segment dates/clocks and labels share fields for this calculation
  // only. The existing reader is bounded; no reader survives in the result.
  const readParts = createZonedPartsReader();
  const push = (dateKey: string, entry: MonthCellEntry) => {
    const list = map.get(dateKey);
    if (list) list.push(entry);
    else map.set(dateKey, [entry]);
  };

  for (const { key: occurrenceKey, event } of occurrences) {
    if (event.allDay) {
      for (const segment of allDayDisplaySegments(event, window)) {
        push(segment.dateKey, {
          event,
          key: occurrenceKey,
          isContinuation: segment.isContinuation,
          time: segment.isContinuation ? CONTINUATION_LABEL : '',
        });
      }
      continue;
    }

    // Identity is the **occurrence** key, not the event id — DP-081. Two
    // occurrences of one weekly series must not be read as the same row, and
    // both halves of one cross-midnight occurrence must be. That is the exact
    // property the conflict check and the counts below deduplicate on.
    for (const segment of eventDisplaySegments(event, occurrenceKey, displayTimezone, window, readParts)) {
      push(segment.dateKey, {
        event,
        key: segment.key,
        isContinuation: segment.isContinuation,
        time: segment.isContinuation
          ? CONTINUATION_LABEL
          : eventStartTimeInZone(event, displayTimezone, readParts),
      });
    }
  }

  // All-day first, then by start time — the原檔's `dayEvents()` ordering. A
  // continuation starts at midnight, so it naturally leads the timed rows.
  for (const list of map.values()) {
    list.sort((left, right) => {
      if (left.event.allDay !== right.event.allDay) return left.event.allDay ? -1 : 1;
      if (left.isContinuation !== right.isContinuation) return left.isContinuation ? -1 : 1;
      return left.time.localeCompare(right.time);
    });
  }
  return map;
}

/** Stored order per day, matching the原檔's `stickersOn()`. */
function groupStickersByDate(stickers: Sticker[]): Map<string, Sticker[]> {
  const map = new Map<string, Sticker[]>();
  for (const sticker of stickers) {
    const list = map.get(sticker.date);
    if (list) list.push(sticker);
    else map.set(sticker.date, [sticker]);
  }
  return map;
}

/**
 * Two timed events overlapping — the red dot in the corner.
 *
 * DP-064 replaced the same-day clock-string comparison this used to do with the
 * shared instant check: `minutes(end) = 30 < minutes(start) = 1380` meant a
 * cross-midnight event could never be flagged, however obvious the overlap.
 *
 * Entries are compared, not segments: the same occurrence appearing twice in a
 * cell would otherwise be read as conflicting with itself.
 *
 * DP-081: `key` is now the occurrence key, so two occurrences of one weekly
 * series landing in the same cell are compared like any other pair, while the
 * two halves of one cross-midnight occurrence still share a key and are skipped.
 * Each entry's `event` carries that occurrence's own instants, so the overlap
 * test reads the times actually drawn rather than the first occurrence's.
 */
function hasOverlap(entries: MonthCellEntry[]): boolean {
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const left = entries[i]!;
      const right = entries[j]!;
      if (left.key === right.key) continue;
      if (occurrencesConflict(left.event, right.event)) return true;
    }
  }
  return false;
}
