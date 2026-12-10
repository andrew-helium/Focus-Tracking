import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  addDays,
  buildChartData,
  clampChartWindow,
  clampViewCategories,
  formatDurationShort,
  moveCategory,
  orderCategories,
  maxBarsForSpan,
  resolveDefaultBars,
  resolveRange,
  sliderNotches,
  spanDays,
  startOfDay,
  toDayKey,
  knownXInterval,
  xAxisLabels,
  xLabelChoices,
  yAxisScale,
  Y_INTERVALS,
  LOG_Y_INTERVALS,
  logPieces,
  logWindowMinutes,
  logYTicks,
  formatClockLabel,
  PRESET_LABELS,
  segmentsInStackOrder,
  type ChartBucket,
  type ChartData,
  type ChartCategory,
  type ChartPreset,
  type ChartSession,
  type WeekStartsOn,
} from './session-stats';

export type ChartDefaults = Record<ChartPreset, { mode: 'hour' | 'day' | 'week' | 'month' | 'year' | 'custom'; bars: number }>;

type ChartPrefs = {
  preset: ChartPreset;
  customStart: string;
  customEnd: string;
  lastBars: Partial<Record<ChartPreset, number>>;
  yInterval: number | null;
  logYInterval: number | null;
  xInterval: string | null;
  viewCount: number;
  viewWindows: { start: string; end: string }[];
  viewCategories: (string[] | null)[];
  viewCategoryOrders: string[][];
  segmentViews: Partial<Record<'engagement' | 'length', { categories: (string[] | null)[]; orders: string[][] }>>;
  chartHeight: number | null;
  axisFontSize: number | null;
};

export type ChartSegmentKey = 'category' | 'engagement' | 'length';

type SegmentLists = { categories: (string[] | null)[]; orders: string[][] };

const EMPTY_SEGMENT_LISTS: SegmentLists = { categories: [], orders: [] };

function segmentLists(prefs: ChartPrefs, key: ChartSegmentKey): SegmentLists {
  if (key === 'category') return { categories: prefs.viewCategories, orders: prefs.viewCategoryOrders };
  return prefs.segmentViews[key] ?? EMPTY_SEGMENT_LISTS;
}

function withSegmentLists(prefs: ChartPrefs, key: ChartSegmentKey, lists: SegmentLists): ChartPrefs {
  if (key === 'category') return { ...prefs, viewCategories: lists.categories, viewCategoryOrders: lists.orders };
  return { ...prefs, segmentViews: { ...prefs.segmentViews, [key]: lists } };
}

const DAY_MS = 86400000;
const MAX_CHART_VIEWS = 5;
const PAN_PAST_MS = 5 * 365 * DAY_MS;

function knownYInterval(value: unknown): number | null {
  const n = Number(value);
  return Y_INTERVALS.some((item) => item.seconds === n) ? n : null;
}

function knownLogYInterval(value: unknown): number | null {
  const n = Number(value);
  return LOG_Y_INTERVALS.some((item) => item.minutes === n) ? n : null;
}

const PREFS_KEY = 'focus-tracker-sessions-chart';
const UNCATEGORIZED_COLOR = '#9aa69f';
const ERROR_RED = '#b3261e';

const PRESETS = Object.keys(PRESET_LABELS) as ChartPreset[];

function themeColor(variable: string, fallback: string): string {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
    return raw ? `hsl(${raw})` : fallback;
  } catch {
    return fallback;
  }
}

function defaultCustomRange(): { customStart: string; customEnd: string } {
  const end = new Date();
  return { customStart: toDayKey(addDays(end, -29)), customEnd: toDayKey(end) };
}

function readWindows(value: unknown): { start: string; end: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const start = (item as { start?: unknown }).start;
    const end = (item as { end?: unknown }).end;
    if (typeof start !== 'string' || typeof end !== 'string') return [];
    return [{ start, end }];
  });
}

function readViewCategories(value: unknown): (string[] | null)[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (item === null) return null;
    if (!Array.isArray(item)) return null;
    return item.filter((id): id is string => typeof id === 'string');
  });
}

function readCategoryOrders(value: unknown): string[][] {
  if (!Array.isArray(value)) return [];
  return value.filter(Array.isArray).map((column) => column.filter((id): id is string => typeof id === 'string'));
}

function readSegmentViews(value: unknown): ChartPrefs['segmentViews'] {
  if (!value || typeof value !== 'object') return {};
  const source = value as Record<string, unknown>;
  const next: ChartPrefs['segmentViews'] = {};
  for (const key of ['engagement', 'length'] as const) {
    const item = source[key];
    if (!item || typeof item !== 'object') continue;
    const record = item as { categories?: unknown; orders?: unknown };
    next[key] = { categories: readViewCategories(record.categories), orders: readCategoryOrders(record.orders) };
  }
  return next;
}

function readPrefs(): ChartPrefs {
  const fallback: ChartPrefs = {
    preset: 'month',
    ...defaultCustomRange(),
    lastBars: {},
    yInterval: null,
    logYInterval: null,
    xInterval: null,
    viewCount: 1,
    viewWindows: [],
    viewCategories: [],
    viewCategoryOrders: [],
    segmentViews: {},
    chartHeight: null,
    axisFontSize: null,
  };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<ChartPrefs> & { bars?: unknown };
    const preset = PRESETS.includes(parsed.preset as ChartPreset) ? (parsed.preset as ChartPreset) : fallback.preset;
    const customStart = typeof parsed.customStart === 'string' && parsed.customStart ? parsed.customStart : fallback.customStart;
    const customEnd = typeof parsed.customEnd === 'string' && parsed.customEnd ? parsed.customEnd : fallback.customEnd;
    const lastBars: Partial<Record<ChartPreset, number>> = {};
    if (parsed.lastBars && typeof parsed.lastBars === 'object') {
      for (const p of PRESETS) {
        const v = (parsed.lastBars as Record<string, unknown>)[p];
        if (typeof v === 'number' && v >= 1) lastBars[p] = Math.floor(v);
      }
    } else if (typeof parsed.bars === 'number' && parsed.bars >= 1) {
      lastBars[preset] = Math.floor(parsed.bars);
    }
    const viewCount = typeof parsed.viewCount === 'number' && parsed.viewCount >= 1 ? Math.min(MAX_CHART_VIEWS, Math.floor(parsed.viewCount)) : 1;
    return {
      preset,
      customStart,
      customEnd,
      lastBars,
      yInterval: knownYInterval(parsed.yInterval),
      logYInterval: knownLogYInterval(parsed.logYInterval),
      xInterval: knownXInterval(parsed.xInterval),
      viewCount,
      viewWindows: readWindows(parsed.viewWindows),
      viewCategories: readViewCategories(parsed.viewCategories),
      viewCategoryOrders: readCategoryOrders(parsed.viewCategoryOrders),
      segmentViews: readSegmentViews(parsed.segmentViews),
      chartHeight: readOptionalRange(parsed.chartHeight, CHART_HEIGHT_MIN, CHART_HEIGHT_MAX),
      axisFontSize: readOptionalRange(parsed.axisFontSize, AXIS_FONT_MIN, AXIS_FONT_MAX),
    };
  } catch {
    return fallback;
  }
}

const CHART_W = 720;
const CHART_HEIGHT_DEFAULT = 320;
const CHART_HEIGHT_MIN = 160;
const CHART_HEIGHT_MAX = 720;
const AXIS_FONT_DEFAULT = 11;
const AXIS_FONT_MIN = 8;
const AXIS_FONT_MAX = 24;
const HEIGHT_AUTO = CHART_HEIGHT_MIN - 10;
const FONT_AUTO = AXIS_FONT_MIN - 1;
const SLIDER_THUMB = 16;

function readOptionalRange(value: unknown, min: number, max: number): number | null {
  if (value == null || value === 'auto') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Auto height follows the full chart row, so extra views keep the same height. */
function autoChartHeight(rowWidth: number): number {
  const raw = Math.round((Math.max(1, rowWidth) * CHART_HEIGHT_DEFAULT) / CHART_W / 10) * 10;
  return Math.min(CHART_HEIGHT_MAX, Math.max(CHART_HEIGHT_MIN, raw));
}

/** Auto font size stays in proportion to the graph height. */
function autoAxisFont(height: number): number {
  const raw = Math.round((height / CHART_HEIGHT_DEFAULT) * AXIS_FONT_DEFAULT);
  return Math.min(AXIS_FONT_MAX, Math.max(AXIS_FONT_MIN, raw));
}

type ChartHover = { view: number; index: number; kind: 'tasks' | 'categories'; categoryId: string; logTitle?: string; logWhen?: string };

const REST_COLOR = '#c4b49a';

export function SessionsChart({
  sessions,
  categories,
  categoryIds,
  chartDefaults,
  rememberLast,
  weekStartsOn,
  showRest = true,
  segmentKey = 'category',
  onSegmentKeyChange,
  chartMode = 'bars',
  logStartHour = 9,
  logEndHour = 5,
}: {
  sessions: ChartSession[];
  categories: ChartCategory[];
  categoryIds: string[];
  chartDefaults: ChartDefaults;
  rememberLast: boolean;
  weekStartsOn: WeekStartsOn;
  showRest?: boolean;
  segmentKey?: ChartSegmentKey;
  onSegmentKeyChange?: (key: ChartSegmentKey) => void;
  chartMode?: 'bars' | 'log';
  logStartHour?: number;
  logEndHour?: number;
}) {
  const [prefs, setPrefs] = useState<ChartPrefs>(readPrefs);
  const [barsOverride, setBarsOverride] = useState<number | null>(null);
  const [hover, setHover] = useState<ChartHover | null>(null);
  const [panMs, setPanMs] = useState(0);
  const [yMaxOverride, setYMaxOverride] = useState<number | null>(null);
  const [categoryMenu, setCategoryMenu] = useState<number | null>(null);
  const [categoryDrop, setCategoryDrop] = useState<{ view: number; id: string; place: 'before' | 'after' } | null>(null);
  const [chartWidth, setChartWidth] = useState(CHART_W);
  const [rowWidth, setRowWidth] = useState(CHART_W);
  const chartBoxRef = useRef<HTMLDivElement | null>(null);
  const chartRowRef = useRef<HTMLDivElement | null>(null);
  const categoryMenuRef = useRef<HTMLDivElement | null>(null);
  const categoryDrag = useRef('');

  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* private mode — prefs just won't persist */
    }
  }, [prefs]);

  useEffect(() => {
    if (categoryMenu === null) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && categoryMenuRef.current?.contains(target)) return;
      setCategoryMenu(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [categoryMenu]);

  useEffect(() => {
    setCategoryMenu(null);
    setHover(null);
  }, [segmentKey]);

  const muted = useMemo(() => themeColor('--muted-foreground', '#6b7280'), []);
  const grid = useMemo(() => themeColor('--border', '#e5e0d5'), []);
  const card = useMemo(() => themeColor('--card', '#ffffff'), []);
  const cardFg = useMemo(() => themeColor('--card-foreground', '#1c1c1c'), []);
  const primary = useMemo(() => themeColor('--primary', '#2f6b5e'), []);

  const colorOf = (categoryId: string): string => {
    if (!categoryId) return UNCATEGORIZED_COLOR;
    return categories.find((c) => c.id === categoryId)?.color ?? UNCATEGORIZED_COLOR;
  };
  const nameOf = (categoryId: string): string => {
    if (!categoryId) return 'Uncategorized';
    return categories.find((c) => c.id === categoryId)?.name ?? 'Uncategorized';
  };

  const range = useMemo(
    () => resolveRange(prefs.preset, prefs.customStart, prefs.customEnd),
    [prefs.preset, prefs.customStart, prefs.customEnd],
  );
  const clampPan = (next: number): number => {
    if (range.error) return 0;
    const span = range.endMs - range.startMs;
    const todayEnd = startOfDay(new Date()).getTime() + DAY_MS;
    const minStart = todayEnd - PAN_PAST_MS;
    const maxEnd = todayEnd + span;
    let start = range.startMs + next;
    let end = range.endMs + next;
    if (end > maxEnd) {
      const shift = end - maxEnd;
      start -= shift;
      end -= shift;
    }
    if (start < minStart) {
      const shift = minStart - start;
      start += shift;
    }
    return start - range.startMs;
  };
  const pan = range.error ? 0 : clampPan(panMs);
  const viewStart = range.startMs + pan;
  const viewEnd = range.endMs + pan;
  const maxBars = useMemo(() => maxBarsForSpan(viewStart, viewEnd), [viewStart, viewEnd]);
  const notches = useMemo(() => sliderNotches(viewStart, viewEnd), [viewStart, viewEnd]);
  const spanFloat = (viewEnd - viewStart) / DAY_MS;

  const remembered = rememberLast ? prefs.lastBars[prefs.preset] : undefined;
  const rememberedValid = typeof remembered === 'number' && remembered >= 1 && remembered <= maxBars ? Math.floor(remembered) : undefined;
  const fallbackDef = { mode: 'day' as const, bars: 30 };
  const def = chartDefaults[prefs.preset] ?? fallbackDef;
  const defaulted = resolveDefaultBars(def.mode, def.bars, spanFloat, maxBars);
  const logToday = chartMode === 'log' && prefs.preset === 'today';
  const bars = logToday ? 1 : (barsOverride ?? rememberedValid ?? defaulted);
  const maxViews = categoryIds.length === 0 ? 1 : Math.min(MAX_CHART_VIEWS, Math.max(2, categoryIds.length));
  const viewCount = Math.min(maxViews, Math.max(1, Math.floor(prefs.viewCount) || 1));
  const comparing = !range.error && viewCount > 1;
  const parentStart = range.error ? '' : toDayKey(new Date(range.startMs));
  const parentEnd = range.error ? '' : toDayKey(new Date(range.endMs - 1));

  const data = useMemo(
    () =>
      buildChartData(
        sessions,
        prefs.preset,
        bars,
        prefs.customStart,
        prefs.customEnd,
        Date.now(),
        comparing || pan === 0 ? null : { startMs: viewStart, endMs: viewEnd },
        weekStartsOn,
      ),
    [sessions, prefs.preset, bars, prefs.customStart, prefs.customEnd, comparing, pan, viewStart, viewEnd, weekStartsOn],
  );

  const resetAxes = () => {
    setPanMs(0);
    setYMaxOverride(null);
    setHover(null);
    setPrefs((prev) => ({ ...prev, viewWindows: [] }));
  };

  const choosePreset = (preset: ChartPreset) => {
    setPrefs((prev) => ({ ...prev, preset }));
    setBarsOverride(null);
    resetAxes();
  };

  const changeCustom = (field: 'customStart' | 'customEnd', value: string) => {
    setPrefs((prev) => ({ ...prev, [field]: value }));
    setBarsOverride(null);
    resetAxes();
  };

  const setBars = (value: number) => {
    const v = Math.min(maxBars, Math.max(1, Math.floor(value) || 1));
    setBarsOverride(v);
    if (rememberLast) setPrefs((prev) => ({ ...prev, lastBars: { ...prev.lastBars, [prev.preset]: v } }));
  };

  const activeSegments = segmentLists(prefs, segmentKey);
  const viewCategoryLists = useMemo(
    () => Array.from({ length: viewCount }, (_, index) => orderCategories(activeSegments.orders[index], categoryIds)),
    [viewCount, activeSegments.orders, categoryIds],
  );
  const viewOrders = useMemo(
    () => viewCategoryLists.map((list, index) => {
      const selected = comparing ? clampViewCategories(activeSegments.categories[index] ?? null, categoryIds) : categoryIds;
      const selectedSet = new Set(selected);
      return list.filter((id) => selectedSet.has(id));
    }),
    [viewCategoryLists, comparing, activeSegments.categories, categoryIds],
  );
  const viewWindows = useMemo(
    () => viewOrders.map((_, index) => {
      const stored = prefs.viewWindows[index];
      return clampChartWindow(stored?.start ?? '', stored?.end ?? '', parentStart, parentEnd);
    }),
    [viewOrders, prefs.viewWindows, parentStart, parentEnd],
  );
  const viewCharts = useMemo(() => {
    if (!comparing) return [data];
    return viewWindows.map((window) => {
      const startMs = new Date(`${window.start}T00:00:00`).getTime();
      const endMs = new Date(`${window.end}T00:00:00`).getTime() + DAY_MS;
      return buildChartData(sessions, 'custom', bars, window.start, window.end, Date.now(), { startMs, endMs }, weekStartsOn, true);
    });
  }, [comparing, data, viewWindows, sessions, bars, weekStartsOn]);
  const setViewWindow = (index: number, field: 'start' | 'end', value: string) => {
    setHover(null);
    setPrefs((prev) => {
      const windows = viewOrders.map((_, item) => {
        const stored = prev.viewWindows[item];
        return clampChartWindow(stored?.start ?? '', stored?.end ?? '', parentStart, parentEnd);
      });
      const current = windows[index] ?? { start: parentStart, end: parentEnd };
      windows[index] = clampChartWindow(field === 'start' ? value : current.start, field === 'end' ? value : current.end, parentStart, parentEnd, field);
      return { ...prev, viewWindows: windows };
    });
  };
  const resetViewWindow = (index: number) => {
    setHover(null);
    setPrefs((prev) => {
      const windows = prev.viewWindows.slice();
      while (windows.length <= index) windows.push({ start: parentStart, end: parentEnd });
      windows[index] = { start: parentStart, end: parentEnd };
      return { ...prev, viewWindows: windows };
    });
  };
  const setViews = (value: number) => {
    const next = Math.min(maxViews, Math.max(1, Math.floor(value) || 1));
    setCategoryMenu(null);
    setPrefs((prev) => {
      const viewWindows = Array.from({ length: next }, (_, index) => {
        const stored = prev.viewWindows[index];
        if (!parentStart || !parentEnd) return stored ?? { start: parentStart, end: parentEnd };
        return clampChartWindow(stored?.start ?? '', stored?.end ?? '', parentStart, parentEnd);
      });
      const current = segmentLists(prev, segmentKey);
      const lists = {
        categories: Array.from({ length: next }, (_, index) => current.categories[index] ?? null),
        orders: Array.from({ length: next }, (_, index) => orderCategories(current.orders[index], categoryIds)),
      };
      return { ...withSegmentLists(prev, segmentKey, lists), viewCount: next, viewWindows };
    });
    setHover(null);
  };
  const segmentCopy = segmentKey === 'category'
    ? { order: 'Category order', reorder: 'Reorder categories', group: 'categories', any: 'Any category', none: 'No categories', missing: 'No category', count: (n: number) => `${n} categories` }
    : { order: 'Stack order', reorder: 'Stack order', group: 'groups', any: 'All', none: 'None', missing: 'Unlinked', count: (n: number) => `${n} groups` };
  const categorySummary = (selected: string[]): string => {
    if (selected.length === categoryIds.length) return segmentCopy.any;
    if (selected.length === 0) return segmentCopy.none;
    if (selected.length === 1) return selected[0] ? nameOf(selected[0]) : segmentCopy.missing;
    return segmentCopy.count(selected.length);
  };
  const setViewCategories = (index: number, next: string[] | null) => {
    setHover(null);
    setPrefs((prev) => {
      const current = segmentLists(prev, segmentKey);
      const categories = Array.from({ length: viewCount }, (_, item) => current.categories[item] ?? null);
      categories[index] = next;
      return withSegmentLists(prev, segmentKey, { categories, orders: current.orders });
    });
  };
  const toggleViewCategory = (index: number, id: string) => {
    const current = new Set(viewOrders[index] ?? []);
    if (current.has(id)) current.delete(id);
    else current.add(id);
    const next = (viewCategoryLists[index] ?? categoryIds).filter((item) => current.has(item));
    setViewCategories(index, next.length === categoryIds.length ? null : next);
  };
  const reorderViewCategory = (index: number, movingId: string, targetId: string, place: 'before' | 'after') => {
    if (!movingId || movingId === targetId) return;
    setPrefs((prev) => {
      const current = segmentLists(prev, segmentKey);
      const orders = Array.from({ length: viewCount }, (_, item) => orderCategories(current.orders[item], categoryIds));
      orders[index] = moveCategory(orders[index] ?? categoryIds, movingId, targetId, place);
      return withSegmentLists(prev, segmentKey, { categories: current.categories, orders });
    });
  };

  const buckets = data.buckets;
  const restInView = (bucket: ChartBucket, order: string[]): number => {
    if (!showRest) return 0;
    const ids = new Set(order);
    return bucket.restByCategory.reduce((sum, seg) => (ids.has(seg.categoryId) ? sum + seg.seconds : sum), 0);
  };
  const secondsInView = (bucket: ChartBucket, order: string[]): number => {
    const ids = new Set(order);
    const focus = bucket.byCategory.reduce((sum, seg) => (ids.has(seg.categoryId) ? sum + seg.seconds : sum), 0);
    return focus + restInView(bucket, order);
  };
  const maxTotal = viewCharts.reduce(
    (max, chart, chartIndex) => (chart.buckets ?? []).reduce((inner, bucket) => Math.max(inner, secondsInView(bucket, viewOrders[chartIndex] ?? [])), max),
    0,
  );
  const timeLog = chartMode === 'log';
  const logStart = Number.isInteger(logStartHour) && logStartHour >= 0 && logStartHour <= 23 ? logStartHour : 9;
  const logEnd = Number.isInteger(logEndHour) && logEndHour >= 0 && logEndHour <= 23 ? logEndHour : 5;
  const logSpan = logWindowMinutes(logStart, logEnd);
  const logTicks = logYTicks(logSpan, prefs.logYInterval);
  const scaled = yAxisScale(maxTotal, yMaxOverride, prefs.yInterval);
  const ticks = timeLog ? logTicks : scaled.ticks;
  const top = timeLog ? logSpan : scaled.top;
  const windowsMoved = comparing && viewWindows.some((window) => window.start !== parentStart || window.end !== parentEnd);
  const axesMoved = pan !== 0 || yMaxOverride != null || windowsMoved;
  const chartHeight = prefs.chartHeight ?? autoChartHeight(rowWidth);
  const axisFontSize = prefs.axisFontSize ?? autoAxisFont(chartHeight);
  const marginLeft = Math.max(timeLog ? 58 : 40, Math.round(axisFontSize * (timeLog ? 5.8 : 4.4)));
  const marginRight = 12;
  const marginTop = Math.max(10, Math.round(axisFontSize * 0.7));
  const plotW = Math.max(40, chartWidth - marginLeft - marginRight);
  const xChoices = xLabelChoices(viewStart, viewEnd);
  const xSelected = xChoices.find((choice) => choice.id === prefs.xInterval) ?? xChoices[0];
  const chartLabels = (chart: ChartData) => {
    if (logToday) {
      const labels = chart.buckets.map((bucket) => ({ atMs: bucket.startMs, text: bucket.label }));
      return { labels, rotate: false };
    }
    const choices = xLabelChoices(chart.startMs, chart.endMs);
    const selected = choices.find((choice) => choice.id === prefs.xInterval) ?? choices[0];
    const manual = selected.unit ? xAxisLabels(chart.startMs, chart.endMs, selected.unit, selected.step, weekStartsOn) : null;
    const every = Math.max(1, Math.ceil(chart.buckets.length / 12));
    const labels = manual ?? chart.buckets.filter((_, index) => index % every === 0).map((bucket) => ({ atMs: bucket.startMs, text: bucket.label }));
    return { labels, rotate: labels.length * axisFontSize * 4.2 > plotW };
  };
  const labelLayouts = viewCharts.map(chartLabels);
  const axisLabels = labelLayouts[0]?.labels ?? [];
  const rotateXLabels = labelLayouts.some((layout) => layout.rotate);
  const desiredBottom = rotateXLabels ? Math.max(48, Math.round(axisFontSize * 5)) : Math.max(24, Math.round(axisFontSize + 18));
  const xAxisBottom = Math.min(desiredBottom, Math.max(18, chartHeight - marginTop - 40));
  const plotH = Math.max(24, chartHeight - marginTop - xAxisBottom);
  const svgHeight = marginTop + plotH + xAxisBottom;
  const margin = { left: marginLeft, right: marginRight, top: marginTop, bottom: xAxisBottom };

  useEffect(() => {
    const chartNode = chartBoxRef.current;
    const rowNode = chartRowRef.current;
    if (!chartNode && !rowNode) return;
    const update = () => {
      if (chartNode) {
        const next = Math.round(chartNode.clientWidth);
        if (next > 0) setChartWidth((prev) => (prev === next ? prev : next));
      }
      if (rowNode) {
        const next = Math.round(rowNode.clientWidth);
        if (next > 0) setRowWidth((prev) => (prev === next ? prev : next));
      }
    };
    update();
    const observer = new ResizeObserver(update);
    if (chartNode) observer.observe(chartNode);
    if (rowNode) observer.observe(rowNode);
    return () => observer.disconnect();
  }, [viewCount, data.error]);

  const svgUnit = (axis: 'x' | 'y', svg: SVGSVGElement | null): number => {
    const rect = svg?.getBoundingClientRect();
    if (!rect) return 1;
    const size = axis === 'x' ? rect.width / chartWidth : rect.height / svgHeight;
    return size > 0 ? size : 1;
  };

  const startYDrag = (event: ReactPointerEvent) => {
    event.preventDefault();
    const originY = event.clientY;
    const originMax = top;
    const svg = event.currentTarget instanceof SVGElement ? event.currentTarget.ownerSVGElement : null;
    const scale = svgUnit('y', svg);
    const move = (ev: PointerEvent) => {
      const dy = (ev.clientY - originY) / scale;
      setYMaxOverride(Math.max(60, originMax * Math.exp(dy / plotH)));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const startXDrag = (event: ReactPointerEvent) => {
    if (range.error || comparing) return;
    event.preventDefault();
    const originX = event.clientX;
    const originPan = pan;
    const span = viewEnd - viewStart;
    const svg = event.currentTarget instanceof SVGElement ? event.currentTarget.ownerSVGElement : null;
    const scale = svgUnit('x', svg);
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - originX) / scale;
      let next = originPan - (dx / plotW) * span;
      if (data.weekAligned) next = Math.round(next / (7 * DAY_MS)) * (7 * DAY_MS);
      setPanMs(clampPan(next));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const startViewDrag = (viewIndex: number, event: ReactPointerEvent) => {
    if (!comparing || range.error) return;
    event.preventDefault();
    const chart = viewCharts[viewIndex];
    if (!chart) return;
    const originX = event.clientX;
    const originStart = chart.startMs;
    const span = chart.endMs - chart.startMs;
    const svg = event.currentTarget instanceof SVGElement ? event.currentTarget.ownerSVGElement : null;
    const scale = svgUnit('x', svg);
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - originX) / scale;
      let start = originStart - (dx / plotW) * span;
      let end = start + span;
      if (start < range.startMs) {
        end += range.startMs - start;
        start = range.startMs;
      }
      if (end > range.endMs) {
        start -= end - range.endMs;
        end = range.endMs;
      }
      if (start < range.startMs) start = range.startMs;
      const next = { start: toDayKey(new Date(start)), end: toDayKey(new Date(end - 1)) };
      setPrefs((prev) => {
        const windows = prev.viewWindows.slice();
        while (windows.length <= viewIndex) windows.push({ start: parentStart, end: parentEnd });
        if (windows[viewIndex]?.start === next.start && windows[viewIndex]?.end === next.end) return prev;
        windows[viewIndex] = next;
        return { ...prev, viewWindows: windows };
      });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const y = (v: number): number => margin.top + plotH - (v / Math.max(top, 1)) * plotH;
  return (
    <div>
      <div className="toolbar" style={{ marginBottom: 4 }}>
        <div className="segmented" role="group" aria-label="Chart time range">
          {PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              className={prefs.preset === p ? 'selected' : ''}
              aria-pressed={prefs.preset === p}
              onClick={() => choosePreset(p)}
              data-testid={`button-chart-preset-${p}`}
            >
              {PRESET_LABELS[p]}
            </button>
          ))}
        </div>
      </div>
      {prefs.preset === 'custom' && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 4 }}>
          <input
            type="date"
            className="input"
            style={{ width: 152 }}
            aria-label="Custom range start date"
            value={prefs.customStart}
            onChange={(e) => changeCustom('customStart', e.target.value)}
            data-testid="input-chart-start"
          />
          <span className="row-sub">to</span>
          <input
            type="date"
            className="input"
            style={{ width: 152 }}
            aria-label="Custom range end date"
            value={prefs.customEnd}
            onChange={(e) => changeCustom('customEnd', e.target.value)}
            data-testid="input-chart-end"
          />
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', columnGap: 12, rowGap: 8, alignItems: 'center', margin: '6px 0 2px' }}>
        <span className="quiet-label" style={{ whiteSpace: 'nowrap', gridColumn: 1, gridRow: 1 }}>
          Views
        </span>
        <input
          type="range"
          min={1}
          max={maxViews}
          step={1}
          value={viewCount}
          onChange={(e) => setViews(Number(e.target.value))}
          aria-label="Number of views"
          data-testid="input-chart-views"
          style={{ gridColumn: 2, gridRow: 1, width: '100%', accentColor: primary, margin: 0 }}
        />
        <span className="badge" data-testid="chart-view-count" style={{ whiteSpace: 'nowrap', gridColumn: 3, gridRow: 1 }}>
          {viewCount} {viewCount === 1 ? 'view' : 'views'}
        </span>
        {!logToday && <span className="quiet-label" style={{ whiteSpace: 'nowrap', gridColumn: 1, gridRow: 2 }}>
          Bars
        </span>}
        {!logToday && <input
          type="range"
          min={1}
          max={maxBars}
          step={1}
          value={bars}
          onChange={(e) => setBars(Number(e.target.value))}
          aria-label="Number of bars"
          data-testid="input-chart-bars"
          style={{ gridColumn: 2, gridRow: 2, width: '100%', accentColor: primary, margin: 0 }}
        />}
        {!logToday && <span className="badge" data-testid="chart-bar-count" style={{ whiteSpace: 'nowrap', gridColumn: 3, gridRow: 2 }}>
          {data.weekAligned ? `${buckets.length} ${buckets.length === 1 ? 'week' : 'weeks'}` : `${bars} ${bars === 1 ? 'bar' : 'bars'}`}
        </span>}
        {!logToday && <div style={{ position: 'relative', height: 46, gridColumn: 2, gridRow: 3 }} data-testid="chart-notch-row">
          <div
            data-testid="chart-notch-axis"
            style={{
              position: 'absolute',
              left: SLIDER_THUMB / 2,
              right: SLIDER_THUMB / 2,
              top: 5,
              height: 2,
              background: grid,
              borderRadius: 1,
            }}
          />
          {notches.map((n, i) => {
            const fraction = maxBars <= 1 ? 0 : (n.value - 1) / (maxBars - 1);
            const align = fraction <= 0 ? 'left' : fraction >= 1 ? 'right' : 'center';
            const active = n.value === bars;
            const tickWidth = active ? 3 : 2;
            return (
              <button
                key={n.value}
                type="button"
                onClick={() => setBars(n.value)}
                title={`${n.value} ${n.value === 1 ? 'bar' : 'bars'}`}
                data-testid={`button-chart-notch-${n.value}`}
                style={{
                  position: 'absolute',
                  left: `calc(${fraction} * (100% - ${SLIDER_THUMB}px) + ${SLIDER_THUMB / 2}px)`,
                  top: 0,
                  transform:
                    align === 'left'
                      ? `translateX(-${tickWidth / 2}px)`
                      : align === 'right'
                        ? `translateX(calc(-100% + ${tickWidth / 2}px))`
                        : 'translateX(-50%)',
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: align === 'left' ? 'flex-start' : align === 'right' ? 'flex-end' : 'center',
                  gap: 3,
                }}
              >
                <span
                  data-testid="chart-notch-tick"
                  style={{ width: tickWidth, height: 9, background: active ? primary : muted, borderRadius: 1, flex: 'none' }}
                />
                <span
                  style={{
                    fontSize: 10,
                    lineHeight: 1.2,
                    color: muted,
                    fontWeight: active ? 700 : 400,
                    whiteSpace: 'nowrap',
                    marginTop: i % 2 === 1 ? 13 : 0,
                  }}
                >
                  {n.label}
                </span>
              </button>
            );
          })}
        </div>}
      </div>
      <div className="toolbar" style={{ margin: '4px 0 8px' }}>
        <label className="row-sub" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          Y interval
          <select
            className="select compact"
            aria-label="Y axis interval"
            value={timeLog ? (prefs.logYInterval ?? 'auto') : (prefs.yInterval ?? 'auto')}
            onChange={(e) => setPrefs((prev) => (timeLog
              ? { ...prev, logYInterval: e.target.value === 'auto' ? null : Number(e.target.value) }
              : { ...prev, yInterval: e.target.value === 'auto' ? null : Number(e.target.value) }))}
            data-testid="select-chart-y-interval"
          >
            {(timeLog ? LOG_Y_INTERVALS : Y_INTERVALS).map((item) => (
              <option key={item.label} value={'minutes' in item ? (item.minutes ?? 'auto') : (item.seconds ?? 'auto')}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label className="row-sub" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          X interval
          <select
            className="select compact"
            aria-label="X axis interval"
            value={xSelected.id}
            onChange={(e) => setPrefs((prev) => ({ ...prev, xInterval: e.target.value === 'auto' ? null : e.target.value }))}
            data-testid="select-chart-x-interval"
          >
            {xChoices.map((choice) => (
              <option key={choice.id} value={choice.id}>
                {choice.label}
              </option>
            ))}
          </select>
        </label>
        <label className="row-sub" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          Color selection
          <select
            className="select compact"
            aria-label="Color selection"
            value={segmentKey}
            onChange={(e) => onSegmentKeyChange?.(e.target.value === 'engagement' || e.target.value === 'length' ? e.target.value : 'category')}
            data-testid="select-chart-split"
          >
            <option value="category">Category of work</option>
            <option value="engagement">Engagement</option>
            <option value="length">Project length</option>
          </select>
        </label>
        {segmentKey !== 'category' && (
          <span className="chart-split-legend" data-testid="chart-split-legend">
            {categories.filter((item) => item.id !== 'unlinked').map((item) => (
              <span className="chart-split-key" key={item.id}>
                <span className="dot" style={{ '--cat-color': item.color } as React.CSSProperties} />
                {item.name}
              </span>
            ))}
          </span>
        )}
        {axesMoved && (
          <button type="button" className="btn btn-quiet btn-small" onClick={resetAxes} data-testid="button-chart-reset-axes">
            Reset axes
          </button>
        )}
      </div>
      <div className="row-sub" data-testid="chart-range-label" style={{ marginBottom: 10 }}>
        {data.rangeLabel}
        {!timeLog && yMaxOverride != null && <span data-testid="chart-y-max"> · scale {formatDurationShort(top)}</span>}
      </div>
      {data.error && (
        <div className="row-sub" style={{ color: ERROR_RED, marginBottom: 10 }} data-testid="chart-range-error">
          {data.error}
        </div>
      )}
      {!data.error && (
        <>
          {maxTotal === 0 && (
            <div className="empty" style={{ marginBottom: 8 }}>
              <strong>No sessions in this range yet</strong>
            </div>
          )}
          {maxTotal > 0 && (
          <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginBottom: 12 }}>
            <div>
              <div className="quiet-label">Total focus</div>
              <div style={{ fontWeight: 650, fontSize: 17 }} data-testid="stat-chart-total">
                {formatDurationShort(data.totalSeconds)}
              </div>
            </div>
            <div>
              <div className="quiet-label">Sessions</div>
              <div style={{ fontWeight: 650, fontSize: 17 }} data-testid="stat-chart-sessions">
                {data.sessionCount}
              </div>
            </div>
            <div>
              <div className="quiet-label">Daily average</div>
              <div style={{ fontWeight: 650, fontSize: 17 }} data-testid="stat-chart-avg">
                {formatDurationShort(Math.round(data.totalSeconds / data.spanDays))}/day
              </div>
            </div>
          </div>
          )}
          <div className="chart-with-stacks">
          <div ref={chartRowRef} className="chart-views" data-testid="chart-views">
            {viewOrders.map((order, viewIndex) => {
            const chart = viewCharts[viewIndex] ?? data;
            const buckets = chart.buckets;
            const spanMs = Math.max(1, chart.endMs - chart.startMs);
            const xAt = (ms: number): number => margin.left + ((ms - chart.startMs) / spanMs) * plotW;
            const layout = labelLayouts[viewIndex] ?? { labels: [] as { atMs: number; text: string }[], rotate: false };
            const axisLabels = layout.labels;
            const rotateXLabels = layout.rotate;
            const hoverBucket = hover && hover.view === viewIndex && hover.index >= 0 && hover.index < buckets.length ? buckets[hover.index] : null;
            const hoverLeftPct = hoverBucket ? Math.min(82, Math.max(18, (((xAt(hoverBucket.startMs) + xAt(hoverBucket.endMs)) / 2 / chartWidth) * 100))) : 0;
            const hoverCategory = hover?.kind === 'tasks' && hoverBucket ? hoverBucket.byCategory.find((seg) => seg.categoryId === hover.categoryId) : null;
            const hoverTasks = hover?.kind === 'tasks' && hoverBucket ? hoverBucket.byTask.filter((task) => task.categoryId === hover.categoryId) : [];
            const hoverOverview = hoverBucket ? order.flatMap((id) => {
              const seg = hoverBucket.byCategory.find((item) => item.categoryId === id);
              return seg && seg.seconds > 0 ? [seg] : [];
            }) : [];
            const hoverRest = hoverBucket ? restInView(hoverBucket, order) : 0;
            const logBars = timeLog ? (() => {
              const allowed = new Set(order);
              const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
              const dayLabel = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
              const whenLabel = (fromMs: number, toMs: number) => {
                const start = new Date(fromMs);
                const end = new Date(toMs);
                const sameDay = start.toDateString() === end.toDateString();
                return sameDay ? `${dayLabel(fromMs)} · ${clock(fromMs)} – ${clock(toMs)}` : `${dayLabel(fromMs)}, ${clock(fromMs)} – ${dayLabel(toMs)}, ${clock(toMs)}`;
              };
              type Item = { y0: number; y1: number; categoryId: string; title: string; when: string; rest: boolean };
              const grouped: Item[][] = buckets.map(() => []);
              for (const session of sessions) {
                const categoryId = typeof session.categoryId === 'string' ? session.categoryId : '';
                if (!allowed.has(categoryId)) continue;
                const start = Date.parse(session.startedAt);
                const seconds = Math.max(0, Math.floor(Number(session.durationSeconds) || 0));
                if (Number.isNaN(start) || seconds <= 0) continue;
                const title = (session.taskTitle || '').trim() || nameOf(categoryId);
                const add = (from: number, to: number, rest: boolean) => {
                  for (const piece of logPieces(from, to, logStart, logEnd)) {
                    for (let index = 0; index < buckets.length; index += 1) {
                      const bucket = buckets[index];
                      const fromMs = Math.max(piece.startMs, bucket.startMs);
                      const toMs = Math.min(piece.endMs, bucket.endMs);
                      if (toMs - fromMs < 1000) continue;
                      const y0 = piece.y0 + (fromMs - piece.startMs) / 60000;
                      const y1 = piece.y0 + (toMs - piece.startMs) / 60000;
                      grouped[index].push({ y0, y1, categoryId, title: rest ? 'Rest' : title, when: whenLabel(fromMs, toMs), rest });
                    }
                  }
                };
                add(start, start + seconds * 1000, false);
                const restSeconds = Math.max(0, Math.floor(Number(session.restSeconds) || 0));
                if (showRest && restSeconds > 0) add(start + seconds * 1000, start + (seconds + restSeconds) * 1000, true);
              }
              return grouped.flatMap((items, index) => {
                const laneEnds: number[] = [];
                const placed = items.slice().sort((a, b) => a.y0 - b.y0 || a.y1 - b.y1).map((item) => {
                  let lane = laneEnds.findIndex((end) => end <= item.y0 + 0.05);
                  if (lane < 0) { lane = laneEnds.length; laneEnds.push(item.y1); }
                  else laneEnds[lane] = item.y1;
                  return { ...item, lane };
                });
                const lanes = Math.max(1, laneEnds.length);
                const bucket = buckets[index];
                const x0 = xAt(bucket.startMs);
                const barW = Math.max(0.5, xAt(bucket.endMs) - x0);
                const inset = Math.min(2, barW * 0.08);
                const slot = Math.max(0.5, barW - inset * 2) / lanes;
                return placed.map((item, itemIndex) => {
                  const natural = y(item.y0) - y(item.y1);
                  const height = Math.max(natural, 2.5);
                  return { key: `${bucket.key}-${itemIndex}`, bucketIndex: index, x: x0 + inset + item.lane * slot, y: y(item.y0) - height, width: Math.max(0.5, slot - (lanes > 1 ? Math.min(1.5, slot * 0.12) : 0)), height, color: item.rest ? REST_COLOR : colorOf(item.categoryId), categoryId: item.categoryId, title: item.title, when: item.when };
                });
              });
            })() : [];
            const hoverViewSeconds = hoverOverview.reduce((sum, seg) => sum + seg.seconds, 0) + hoverRest;
            const dragX = comparing ? (event: ReactPointerEvent) => startViewDrag(viewIndex, event) : startXDrag;
            const resetX = comparing ? () => resetViewWindow(viewIndex) : () => setPanMs(0);
            const viewWindow = viewWindows[viewIndex] ?? { start: parentStart, end: parentEnd };
            const allSelected = order.length === categoryIds.length;
            return (
            <section
              key={viewIndex}
              className="chart-view"
              data-testid="chart-view"
            >
            {categoryIds.length > 0 && (
              <div className="category-filter chart-view-categories" ref={categoryMenu === viewIndex ? categoryMenuRef : undefined}>
                <button
                  type="button"
                  className="select category-filter-button"
                  aria-haspopup="true"
                  aria-expanded={categoryMenu === viewIndex}
                  aria-label={comparing ? `View ${viewIndex + 1} ${segmentCopy.group}` : segmentCopy.reorder}
                  onClick={() => setCategoryMenu((current) => (current === viewIndex ? null : viewIndex))}
                  data-testid={`button-chart-view-categories-${viewIndex}`}
                >
                  {comparing ? categorySummary(order) : segmentCopy.order}
                </button>
                {categoryMenu === viewIndex && (
                  <div className="category-filter-menu" role="group" aria-label={comparing ? `View ${viewIndex + 1} ${segmentCopy.group}` : segmentCopy.order}>
                    {comparing && (
                    <label className="category-filter-option">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = !allSelected && order.length > 0;
                        }}
                        onChange={() => setViewCategories(viewIndex, allSelected ? [] : null)}
                        data-testid={`checkbox-chart-view-category-any-${viewIndex}`}
                      />
                      <span>{segmentCopy.any}</span>
                    </label>
                    )}
                    {(viewCategoryLists[viewIndex] ?? categoryIds).map((id) => {
                      const dropping = categoryDrop?.view === viewIndex && categoryDrop.id === id;
                      return (
                      <label
                        key={id || 'none'}
                        className={dropping ? `category-filter-option is-drop-${categoryDrop.place}` : 'category-filter-option'}
                        onDragOver={(event) => {
                          if (!categoryDrag.current) return;
                          event.preventDefault();
                          const rect = event.currentTarget.getBoundingClientRect();
                          const place = event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
                          setCategoryDrop((current) => (current?.view === viewIndex && current.id === id && current.place === place ? current : { view: viewIndex, id, place }));
                        }}
                        onDrop={(event) => {
                          event.preventDefault();
                          const rect = event.currentTarget.getBoundingClientRect();
                          const place = event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
                          reorderViewCategory(viewIndex, categoryDrag.current, id, place);
                          categoryDrag.current = '';
                          setCategoryDrop(null);
                        }}
                      >
                        <span
                          className="chart-category-grip"
                          draggable
                          aria-label={`Drag ${id ? nameOf(id) : segmentCopy.missing}`}
                          title="Drag up or down. The top item is drawn on top of the bar."
                          data-testid={`drag-chart-view-category-${viewIndex}-${id || 'none'}`}
                          onDragStart={(event) => {
                            categoryDrag.current = id;
                            event.dataTransfer.setData('text/plain', id || 'uncategorized');
                            event.dataTransfer.effectAllowed = 'move';
                          }}
                          onDragEnd={() => {
                            categoryDrag.current = '';
                            setCategoryDrop(null);
                          }}
                        />
                        {comparing && (
                        <input
                          type="checkbox"
                          checked={order.includes(id)}
                          onChange={() => toggleViewCategory(viewIndex, id)}
                          data-testid={`checkbox-chart-view-category-${viewIndex}-${id || 'none'}`}
                        />
                        )}
                        {id ? <span className="dot" style={{ '--cat-color': colorOf(id) } as React.CSSProperties} /> : null}
                        <span>{id ? nameOf(id) : segmentCopy.missing}</span>
                      </label>
                      );
                    })}
                    {comparing && (
                    <div className="category-filter-footer">
                      <button type="button" className="btn btn-quiet btn-small" onClick={() => setViewCategories(viewIndex, [])} data-testid={`button-chart-view-categories-clear-${viewIndex}`}>
                        Clear all
                      </button>
                    </div>
                    )}
                  </div>
                )}
              </div>
            )}
            {comparing && (
              <div className="chart-view-range">
                <label className="field-label" htmlFor={`chart-view-start-${viewIndex}`}>From</label>
                <input
                  id={`chart-view-start-${viewIndex}`}
                  className="input"
                  type="date"
                  min={parentStart}
                  max={parentEnd}
                  value={viewWindow.start}
                  aria-label={`View ${viewIndex + 1} start date`}
                  data-testid={`input-chart-view-start-${viewIndex}`}
                  onChange={(event) => setViewWindow(viewIndex, 'start', event.target.value)}
                />
                <label className="field-label" htmlFor={`chart-view-end-${viewIndex}`}>To</label>
                <input
                  id={`chart-view-end-${viewIndex}`}
                  className="input"
                  type="date"
                  min={parentStart}
                  max={parentEnd}
                  value={viewWindow.end}
                  aria-label={`View ${viewIndex + 1} end date`}
                  data-testid={`input-chart-view-end-${viewIndex}`}
                  onChange={(event) => setViewWindow(viewIndex, 'end', event.target.value)}
                />
              </div>
            )}
            <div ref={viewIndex === 0 ? chartBoxRef : undefined} style={{ position: 'relative', height: svgHeight }}>
            <svg
              viewBox={`0 0 ${chartWidth} ${svgHeight}`}
              style={{ width: '100%', height: svgHeight, display: 'block', touchAction: 'none' }}
              role="img"
              aria-label={`Focus time chart for ${order.map((id) => (id ? nameOf(id) : 'No category')).join(', ') || 'no categories'}: ${chart.rangeLabel}`}
              data-testid="sessions-chart"
              onMouseLeave={() => setHover(null)}
            >
              <clipPath id={`sessions-plot-clip-${viewIndex}`}>
                <rect x={margin.left} y={margin.top} width={plotW} height={plotH} />
              </clipPath>
              {ticks.map((t) => (
                <g key={t}>
                  <line x1={margin.left} x2={chartWidth - margin.right} y1={y(t)} y2={y(t)} style={{ stroke: grid, strokeWidth: 1 }} />
                  <text x={margin.left - 8} y={y(t) + axisFontSize * 0.35} textAnchor="end" fontSize={axisFontSize} style={{ fill: muted }}>
                    {timeLog ? formatClockLabel(logStart, t) : formatDurationShort(t)}
                  </text>
                </g>
              ))}
              <line
                x1={margin.left}
                x2={chartWidth - margin.right}
                y1={y(0)}
                y2={y(0)}
                style={{ stroke: muted, strokeWidth: 1 }}
              />
              {timeLog ? logBars.map((bar) => {
                const dimmed = hover !== null && hover.view === viewIndex && hover.index !== bar.bucketIndex;
                return (
                  <rect
                    key={bar.key}
                    x={bar.x}
                    y={bar.y}
                    width={bar.width}
                    height={bar.height}
                    fill={bar.color}
                    clipPath={`url(#sessions-plot-clip-${viewIndex})`}
                    opacity={dimmed ? 0.4 : 1}
                    style={{ cursor: 'pointer', transition: 'opacity 120ms' }}
                    data-testid="chart-log-segment"
                    data-category={bar.categoryId || 'none'}
                    onMouseEnter={() => setHover({ view: viewIndex, index: bar.bucketIndex, kind: 'tasks', categoryId: bar.categoryId, logTitle: bar.title, logWhen: bar.when })}
                  >
                    <title>{`${bar.title} · ${bar.when}`}</title>
                  </rect>
                );
              }) : buckets.map((b, i) => {
                const x = xAt(b.startMs);
                const barW = Math.max(0.5, xAt(b.endMs) - x);
                let acc = 0;
                const viewTotal = secondsInView(b, order);
                const restSeconds = restInView(b, order);
                const aboveH = Math.max(0, y(viewTotal) - margin.top);
                const dimmed = hover !== null && hover.view === viewIndex && hover.index !== i;
                return (
                  <g key={b.key} clipPath={`url(#sessions-plot-clip-${viewIndex})`} opacity={dimmed ? 0.4 : 1} style={{ transition: 'opacity 120ms' }}>
                    <title>{`${b.fullLabel}: ${formatDurationShort(viewTotal)}`}</title>
                    {aboveH > 0 && (
                      <rect
                        x={x}
                        y={margin.top}
                        width={barW}
                        height={aboveH}
                        fill="transparent"
                        pointerEvents="all"
                        data-testid="chart-bar-above"
                        onMouseEnter={() => setHover({ view: viewIndex, index: i, kind: 'categories', categoryId: '' })}
                      />
                    )}
                    {segmentsInStackOrder(order, b.byCategory).map((seg) => {
                      const h = (seg.seconds / top) * plotH;
                      const rectY = y(acc + seg.seconds);
                      acc += seg.seconds;
                      return (
                        <rect
                          key={seg.categoryId || 'none'}
                          x={x}
                          y={rectY}
                          width={barW}
                          height={Math.max(h, 2.5)}
                          rx={0}
                          fill={colorOf(seg.categoryId)}
                          style={{ cursor: 'pointer' }}
                          data-testid="chart-bar-segment"
                          data-category={seg.categoryId || 'none'}
                          onMouseEnter={() => setHover({ view: viewIndex, index: i, kind: 'tasks', categoryId: seg.categoryId })}
                        />
                      );
                    })}
                    {restSeconds > 0 && (
                      <rect
                        x={x}
                        y={y(acc + restSeconds)}
                        width={barW}
                        height={Math.max((restSeconds / top) * plotH, 2.5)}
                        fill={REST_COLOR}
                        style={{ cursor: 'pointer' }}
                        data-testid="chart-bar-rest"
                        onMouseEnter={() => setHover({ view: viewIndex, index: i, kind: 'categories', categoryId: '' })}
                      >
                        <title>{`Rest ${formatDurationShort(restSeconds)}`}</title>
                      </rect>
                    )}
                  </g>
                );
              })}
              {axisLabels.map((label) => {
                const x = xAt(label.atMs);
                const frac = (label.atMs - data.startMs) / spanMs;
                const anchor = frac < 0.04 ? 'start' : frac > 0.96 ? 'end' : 'middle';
                return (
                  <g key={`${label.atMs}-${label.text}`}>
                    <line
                      x1={x}
                      x2={x}
                      y1={margin.top + plotH}
                      y2={margin.top + plotH + 4}
                      style={{ stroke: muted, strokeWidth: 1 }}
                      data-testid="chart-x-tick"
                    />
                    {rotateXLabels ? (
                      <text
                        transform={`translate(${x}, ${margin.top + plotH + 8}) rotate(90)`}
                        textAnchor="start"
                        fontSize={axisFontSize}
                        style={{ fill: muted }}
                        data-testid="chart-x-label"
                      >
                        {label.text}
                      </text>
                    ) : (
                      <text
                        x={x}
                        y={margin.top + plotH + axisFontSize + 8}
                        textAnchor={anchor}
                        fontSize={axisFontSize}
                        style={{ fill: muted }}
                        data-testid="chart-x-label"
                      >
                        {label.text}
                      </text>
                    )}
                  </g>
                );
              })}
              <rect
                x={0}
                y={margin.top}
                width={margin.left}
                height={plotH}
                fill="transparent"
                role="slider"
                aria-label={timeLog ? 'Time of day axis' : 'Duration axis'}
                aria-valuemin={0}
                aria-valuemax={Math.round(top)}
                aria-valuenow={Math.round(top)}
                data-testid="chart-axis-y"
                onPointerDown={timeLog ? undefined : startYDrag}
                onDoubleClick={timeLog ? undefined : () => setYMaxOverride(null)}
                style={{ cursor: timeLog ? 'default' : 'ns-resize', fill: 'transparent' }}
              >
                <title>{timeLog ? 'Hours of the day. Change the range in Settings.' : 'Drag to scale the duration axis. Double-click to reset.'}</title>
              </rect>
              <rect
                x={margin.left}
                y={margin.top + plotH}
                width={plotW}
                height={xAxisBottom}
                fill="transparent"
                style={{ cursor: range.error ? 'default' : 'ew-resize' }}
                role="slider"
                aria-label="Time axis"
                data-testid="chart-axis-x"
                onPointerDown={dragX}
                onDoubleClick={resetX}
              >
                <title>{comparing ? 'Drag to move this view inside the selected range. Double-click to use the full range.' : 'Drag to move the time window. Double-click to reset.'}</title>
              </rect>
              {buckets.map((b, i) => (
                <rect
                  key={`below-${b.key}`}
                  x={xAt(b.startMs)}
                  y={margin.top + plotH}
                  width={Math.max(0.5, xAt(b.endMs) - xAt(b.startMs))}
                  height={xAxisBottom}
                  fill="transparent"
                  pointerEvents="all"
                  style={{ cursor: range.error ? 'default' : 'ew-resize' }}
                  data-testid="chart-bar-below"
                  onMouseEnter={() => setHover({ view: viewIndex, index: i, kind: 'categories', categoryId: '' })}
                  onPointerDown={dragX}
                  onDoubleClick={resetX}
                />
              ))}
            </svg>
            {hoverBucket && hover && hover.view === viewIndex && (
              <div
                style={{
                  position: 'absolute',
                  left: `${hoverLeftPct}%`,
                  top: 0,
                  transform: 'translateX(-50%)',
                  maxWidth: 240,
                  minWidth: 150,
                  background: card,
                  color: cardFg,
                  border: `1px solid ${grid}`,
                  borderRadius: 10,
                  padding: '8px 10px',
                  fontSize: 12,
                  pointerEvents: 'none',
                  zIndex: 5,
                  boxShadow: '0 4px 14px rgba(0,0,0,0.12)',
                }}
                data-testid="chart-tooltip"
              >
                {hover.logWhen ? (
                  <>
                    <div style={{ fontWeight: 650, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className="dot" style={{ '--cat-color': hover.logTitle === 'Rest' ? REST_COLOR : colorOf(hover.categoryId), width: 8, height: 8 } as React.CSSProperties} />
                      <span style={{ flex: 1 }}>{hover.logTitle}</span>
                    </div>
                    <div style={{ color: muted, whiteSpace: 'nowrap' }}>{hover.logWhen}</div>
                  </>
                ) : hover.kind === 'tasks' && hoverCategory ? (
                  <>
                    <div style={{ fontWeight: 650, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className="dot" style={{ '--cat-color': colorOf(hover.categoryId), width: 8, height: 8 } as React.CSSProperties} />
                      <span style={{ flex: 1 }}>{nameOf(hover.categoryId)}</span>
                      <span>{formatDurationShort(hoverCategory.seconds)}</span>
                    </div>
                    <div style={{ marginBottom: 4, color: muted }}>{hoverBucket.fullLabel}</div>
                    {hoverTasks.map((task) => (
                      <div key={task.key} data-testid="chart-tooltip-task" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ flex: 1 }}>{task.title}</span>
                        <span>{formatDurationShort(task.seconds)}</span>
                      </div>
                    ))}
                  </>
                ) : (
                  <>
                    <div style={{ fontWeight: 650, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ flex: 1 }}>{hoverBucket.fullLabel}</span>
                      <span>{formatDurationShort(hoverViewSeconds)}</span>
                    </div>
                    {hoverOverview.map((seg) => (
                      <div key={seg.categoryId || 'none'} data-testid="chart-tooltip-category" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className="dot" style={{ '--cat-color': colorOf(seg.categoryId), width: 8, height: 8 } as React.CSSProperties} />
                        <span style={{ flex: 1 }}>{nameOf(seg.categoryId)}</span>
                        <span>{formatDurationShort(seg.seconds)}</span>
                      </div>
                    ))}
                    {hoverRest > 0 && (
                      <div data-testid="chart-tooltip-rest" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className="dot" style={{ '--cat-color': REST_COLOR, width: 8, height: 8 } as React.CSSProperties} />
                        <span style={{ flex: 1 }}>Rest</span>
                        <span>{formatDurationShort(hoverRest)}</span>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
            </div>
            </section>
            );
            })}
          </div>
          </div>
          <div
            style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', columnGap: 12, rowGap: 8, alignItems: 'center', marginTop: 14 }}
            data-testid="chart-size-controls"
          >
            <span className="quiet-label" style={{ whiteSpace: 'nowrap', gridColumn: 1, gridRow: 1 }}>Height</span>
            <input
              type="range"
              min={HEIGHT_AUTO}
              max={CHART_HEIGHT_MAX}
              step={10}
              value={prefs.chartHeight ?? HEIGHT_AUTO}
              onChange={(event) => {
                const next = Number(event.target.value);
                setPrefs((prev) => ({ ...prev, chartHeight: next < CHART_HEIGHT_MIN ? null : next }));
              }}
              aria-label="Graph height"
              data-testid="input-chart-height"
              style={{ gridColumn: 2, gridRow: 1, width: '100%', accentColor: primary, margin: 0 }}
            />
            <span className="badge" data-testid="chart-height-value" style={{ whiteSpace: 'nowrap', gridColumn: 3, gridRow: 1 }} title={prefs.chartHeight == null ? `${chartHeight}px` : undefined}>
              {prefs.chartHeight == null ? 'Auto' : `${chartHeight}px`}
            </span>
            <div style={{ position: 'relative', height: 28, gridColumn: 2, gridRow: 2 }} data-testid="chart-height-notch-row">
              <button
                type="button"
                onClick={() => setPrefs((prev) => ({ ...prev, chartHeight: null }))}
                data-testid="button-chart-height-auto"
                style={{
                  position: 'absolute',
                  left: SLIDER_THUMB / 2,
                  top: 0,
                  transform: `translateX(-${(prefs.chartHeight == null ? 3 : 2) / 2}px)`,
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  gap: 3,
                }}
              >
                <span style={{ width: prefs.chartHeight == null ? 3 : 2, height: 9, background: prefs.chartHeight == null ? primary : muted, borderRadius: 1, flex: 'none' }} />
                <span style={{ fontSize: 10, lineHeight: 1.2, color: muted, fontWeight: prefs.chartHeight == null ? 700 : 400, whiteSpace: 'nowrap' }}>Auto</span>
              </button>
            </div>
            <span className="quiet-label" style={{ whiteSpace: 'nowrap', gridColumn: 1, gridRow: 3 }}>Font Size</span>
            <input
              type="range"
              min={FONT_AUTO}
              max={AXIS_FONT_MAX}
              step={1}
              value={prefs.axisFontSize ?? FONT_AUTO}
              onChange={(event) => {
                const next = Number(event.target.value);
                setPrefs((prev) => ({ ...prev, axisFontSize: next < AXIS_FONT_MIN ? null : next }));
              }}
              aria-label="Font size"
              data-testid="input-chart-label-size"
              style={{ gridColumn: 2, gridRow: 3, width: '100%', accentColor: primary, margin: 0 }}
            />
            <span className="badge" data-testid="chart-label-size-value" style={{ whiteSpace: 'nowrap', gridColumn: 3, gridRow: 3 }} title={prefs.axisFontSize == null ? `${axisFontSize}px` : undefined}>
              {prefs.axisFontSize == null ? 'Auto' : `${axisFontSize}px`}
            </span>
            <div style={{ position: 'relative', height: 28, gridColumn: 2, gridRow: 4 }} data-testid="chart-font-notch-row">
              <button
                type="button"
                onClick={() => setPrefs((prev) => ({ ...prev, axisFontSize: null }))}
                data-testid="button-chart-font-auto"
                style={{
                  position: 'absolute',
                  left: SLIDER_THUMB / 2,
                  top: 0,
                  transform: `translateX(-${(prefs.axisFontSize == null ? 3 : 2) / 2}px)`,
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  gap: 3,
                }}
              >
                <span style={{ width: prefs.axisFontSize == null ? 3 : 2, height: 9, background: prefs.axisFontSize == null ? primary : muted, borderRadius: 1, flex: 'none' }} />
                <span style={{ fontSize: 10, lineHeight: 1.2, color: muted, fontWeight: prefs.axisFontSize == null ? 700 : 400, whiteSpace: 'nowrap' }}>Auto</span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
