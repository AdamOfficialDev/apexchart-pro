import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IChartApi, ISeriesApi, Logical, UTCTimestamp } from 'lightweight-charts';
import {
  DEFAULT_FIB_EXT_LEVELS,
  DEFAULT_FIB_RETRACE_LEVELS,
  DRAWING_TOOLS_CATALOG,
  isVisibleOnTimeframeGroup,
  TIMEFRAME_MAP,
} from '@/data/symbols';
import { formatCompactNumber, formatPrice, generateId, playAlertSound } from '@/lib/utils';
import { buildCandleFootprint, computeFootprintStep } from '@/services/footprint';
import { computeRSIDivergences } from '@/services/rsiDivergence';
import {
  computeLinearRegression,
  computeMarketStructure,
  computeVPVR,
} from '@/services/smartAnalysis';
import { useTradingStore } from '@/store/useTradingStore';
import {
  Candle,
  ChartStyleType,
  DrawingObject,
  DrawingPoint,
  DrawingToolType,
  OrderFlowTick,
  TimeframeId,
} from '@/types/trading';

interface DrawingOverlayProps {
  chart: IChartApi | null;
  series: ISeriesApi<'Candlestick' | 'Bar' | 'Line' | 'Area' | 'Histogram'> | null;
  candles: Candle[];
  symbol: string;
  targetIndicatorId?: string;
  snapValuesByTime?: Map<number, number>;
  timeframe: TimeframeId;
  precision: number;
  minMove?: number;
  chartStyle?: ChartStyleType;
  orderFlowMap?: Map<number, OrderFlowTick[]>;
  orderFlowTickVersion?: number;
  width: number;
  height: number;
  theme: 'dark' | 'light';
  hasRsiDivIndicator?: boolean;
  onCanvasReady?: (canvas: HTMLCanvasElement | null) => void;
  onHitTestExpose?: (fn: (x: number, y: number) => string | null) => void;
  onRequestContextMenu?: (
    clientX: number,
    clientY: number,
    localX: number,
    localY: number,
    drawingId: string | null
  ) => void;
}

interface ScreenPoint {
  x: number;
  y: number;
}

const FIB_TIME_NUMS = [0, 1, 2, 3, 5, 8, 13, 21, 34];

function hexWithOpacity(hex: string, opacityPct: number): string {
  const alpha = Math.max(0, Math.min(1, opacityPct / 100));
  const clean = hex.replace('#', '');
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(2)})`;
  }
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(2)})`;
  }
  return hex;
}

function fmtVolShort(v: number): string {
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return v >= 10 ? v.toFixed(0) : v.toFixed(1);
}

function distToSegment(p: ScreenPoint, a: ScreenPoint, b: ScreenPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  from: ScreenPoint,
  to: ScreenPoint,
  size = 10
) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(
    to.x - size * Math.cos(angle - Math.PI / 7),
    to.y - size * Math.sin(angle - Math.PI / 7)
  );
  ctx.lineTo(
    to.x - size * Math.cos(angle + Math.PI / 7),
    to.y - size * Math.sin(angle + Math.PI / 7)
  );
  ctx.closePath();
  ctx.fill();
}

export const DrawingOverlay: React.FC<DrawingOverlayProps> = ({
  chart,
  series,
  candles,
  symbol,
  targetIndicatorId,
  snapValuesByTime,
  timeframe,
  precision,
  minMove = 0.01,
  chartStyle = 'candles',
  orderFlowMap,
  orderFlowTickVersion = 0,
  width,
  height,
  theme,
  hasRsiDivIndicator = false,
  onCanvasReady,
  onHitTestExpose,
  onRequestContextMenu,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const activeTool = useTradingStore((s) => s.activeDrawingTool);
  const setActiveTool = useTradingStore((s) => s.setActiveDrawingTool);
  const drawingColor = useTradingStore((s) => s.drawingColor);
  const drawingLineWidth = useTradingStore((s) => s.drawingLineWidth);
  const drawingLineStyle = useTradingStore((s) => s.drawingLineStyle);
  const stayInDrawingMode = useTradingStore((s) => s.stayInDrawingMode);
  const magnetMode = useTradingStore((s) => s.magnetMode);
  const drawingsLocked = useTradingStore((s) => s.drawingsLocked);
  const drawingsVisible = useTradingStore((s) => s.drawingsVisible);
  const selectedDrawingId = useTradingStore((s) => s.selectedDrawingId);
  const setSelectedDrawingId = useTradingStore((s) => s.setSelectedDrawingId);
  const setEditingDrawingId = useTradingStore((s) => s.setEditingDrawingId);
  const drawingsBySymbol = useTradingStore((s) => s.drawingsBySymbol);
  const addDrawing = useTradingStore((s) => s.addDrawing);
  const updateDrawing = useTradingStore((s) => s.updateDrawing);
  const removeDrawing = useTradingStore((s) => s.removeDrawing);
  const smartOverlays = useTradingStore((s) => s.smartOverlays);
  const rsiDivConfig = useTradingStore((s) => s.rsiDivConfig);
  const footprintConfig = useTradingStore((s) => s.footprintConfig);
  const chartSettings = useTradingStore((s) => s.chartSettings);
  const addToast = useTradingStore((s) => s.addToast);

  const alerts = useTradingStore((s) => s.alerts);
  const positions = useTradingStore((s) => s.positions);
  const updateAlertPrice = useTradingStore((s) => s.updateAlertPrice);
  const updatePositionTPSL = useTradingStore((s) => s.updatePositionTPSL);
  const backtestTrades = useTradingStore((s) => s.backtestTrades);
  const showBacktestOnChart = useTradingStore((s) => s.showBacktestOnChart);

  const tfMeta = TIMEFRAME_MAP[timeframe];
  const tfSec = tfMeta.seconds;

  const symbolDrawings = useMemo(
    () =>
      (drawingsBySymbol[symbol] ?? []).filter((d) => {
        const matchPane = targetIndicatorId
          ? d.targetIndicatorId === targetIndicatorId
          : !d.targetIndicatorId;
        return matchPane && isVisibleOnTimeframeGroup(d.visibility, tfMeta.group);
      }),
    [drawingsBySymbol, symbol, targetIndicatorId, tfMeta.group]
  );

  // Cross-pane Vertical Lines (drawings from other panes extend through this pane)
  const crossPaneVerticalLines = useMemo(
    () =>
      (drawingsBySymbol[symbol] ?? []).filter((d) => {
        if (d.visible === false) return false;
        if (d.type !== 'vline' && d.type !== 'cross_line') return false;
        const isOtherPane = targetIndicatorId
          ? d.targetIndicatorId !== targetIndicatorId
          : Boolean(d.targetIndicatorId);
        return isOtherPane && isVisibleOnTimeframeGroup(d.visibility, tfMeta.group);
      }),
    [drawingsBySymbol, symbol, targetIndicatorId, tfMeta.group]
  );

  const vpvrData = useMemo(() => {
    if (!smartOverlays.showVPVR || candles.length < 15) return null;
    return computeVPVR(candles.slice(-220), 42);
  }, [smartOverlays.showVPVR, candles]);

  const structureData = useMemo(() => {
    const needsStructure =
      smartOverlays.showMarketStructure ||
      smartOverlays.showFVG ||
      smartOverlays.showAutoSR ||
      smartOverlays.showAutoTrendlines;
    if (!needsStructure || candles.length < 24) return null;
    return computeMarketStructure(candles);
  }, [
    smartOverlays.showMarketStructure,
    smartOverlays.showFVG,
    smartOverlays.showAutoSR,
    smartOverlays.showAutoTrendlines,
    candles,
  ]);

  const showRsiDivOverlay = hasRsiDivIndicator;
  const rsiDivSignals = useMemo(() => {
    if (!showRsiDivOverlay || candles.length < 30) return [];
    return computeRSIDivergences(candles, rsiDivConfig, true);
  }, [showRsiDivOverlay, candles, rsiDivConfig]);

  // Live Auto-Alert when a new valid RSI Divergence setup triggers
  const seenDivIdsRef = useRef<Set<string>>(new Set());
  const divInitKeyRef = useRef<string>('');
  useEffect(() => {
    const key = `${symbol}-${timeframe}`;
    if (divInitKeyRef.current !== key) {
      divInitKeyRef.current = key;
      seenDivIdsRef.current = new Set(rsiDivSignals.filter((s) => s.valid).map((s) => s.id));
      return;
    }
    if (!rsiDivConfig.enableAlerts || rsiDivSignals.length === 0) return;

    const latestTime = candles[candles.length - 1]?.time ?? 0;
    for (const sig of rsiDivSignals) {
      if (!sig.valid || seenDivIdsRef.current.has(sig.id)) continue;
      seenDivIdsRef.current.add(sig.id);
      if (latestTime - sig.entryTime <= tfSec * 5) {
        if (chartSettings.playAlertSound) playAlertSound();
        addToast({
          title: `RSI ${sig.kind.toUpperCase()} ${sig.direction === 'bull' ? 'BUY' : 'SELL'} (${symbol})`,
          description: `Entry @ ${formatPrice(sig.entryPrice, precision)} • SL ${formatPrice(
            sig.stopLoss,
            precision
          )}`,
          variant: sig.direction === 'bull' ? 'success' : 'danger',
        });
      }
    }
  }, [
    rsiDivSignals,
    rsiDivConfig.enableAlerts,
    symbol,
    timeframe,
    tfSec,
    candles,
    precision,
    chartSettings.playAlertSound,
    addToast,
  ]);

  const [draftPoints, setDraftPoints] = useState<DrawingPoint[]>([]);
  const [cursorPoint, setCursorPoint] = useState<DrawingPoint | null>(null);
  const [rulerStart, setRulerStart] = useState<DrawingPoint | null>(null);
  const [rulerEnd, setRulerEnd] = useState<DrawingPoint | null>(null);
  const [textDraft, setTextDraft] = useState<{
    x: number;
    y: number;
    points: DrawingPoint[];
    kind: 'text' | 'callout';
    editingId?: string;
  } | null>(null);
  const [textValue, setTextValue] = useState('');
  const [isBrushing, setIsBrushing] = useState(false);
  const isBrushingRef = useRef(false);
  const isErasingRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const pointerDownInfoRef = useRef<{
    x: number;
    y: number;
    pointerType: string;
    startedNewDraft: boolean;
  } | null>(null);
  const brushPointsRef = useRef<DrawingPoint[]>([]);

  const [hoverInteractive, setHoverInteractive] = useState(false);
  const [hoverLineDrag, setHoverLineDrag] = useState(false);

  const syncRenderFnRef = useRef<() => void>(() => {});
  const syncRafRef = useRef<number | null>(null);
  const syncUntilRef = useRef<number>(0);
  const syncLastCoordsRef = useRef<{
    yLo: number | null;
    yHi: number | null;
    x0: number | null;
    x1: number | null;
  }>({ yLo: null, yHi: null, x0: null, x1: null });

  const probePrices = useMemo(() => {
    if (candles.length === 0) return null;
    const start = Math.max(0, candles.length - 80);
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = start; i < candles.length; i++) {
      if (candles[i].low < lo) lo = candles[i].low;
      if (candles[i].high > hi) hi = candles[i].high;
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
    if (Math.abs(hi - lo) < 1e-12) hi = lo + Math.max(Math.abs(lo) * 0.01, 1e-6);
    return { lo, hi };
  }, [candles]);

  const checkAndRenderAxisSync = useCallback(() => {
    if (!chart || !series || candles.length === 0 || !probePrices) return;
    const yLoRaw = series.priceToCoordinate(probePrices.lo);
    const yHiRaw = series.priceToCoordinate(probePrices.hi);
    const x0Raw = chart.timeScale().logicalToCoordinate(0 as Logical);
    const x1Raw = chart.timeScale().logicalToCoordinate((candles.length - 1) as Logical);

    const yLo = yLoRaw !== null ? Number(yLoRaw) : null;
    const yHi = yHiRaw !== null ? Number(yHiRaw) : null;
    const x0 = x0Raw !== null ? Number(x0Raw) : null;
    const x1 = x1Raw !== null ? Number(x1Raw) : null;

    const prev = syncLastCoordsRef.current;
    const diff = (a: number | null, b: number | null) =>
      (a === null) !== (b === null) || (a !== null && b !== null && Math.abs(a - b) >= 0.05);

    if (diff(yLo, prev.yLo) || diff(yHi, prev.yHi) || diff(x0, prev.x0) || diff(x1, prev.x1)) {
      syncLastCoordsRef.current = { yLo, yHi, x0, x1 };
      syncRenderFnRef.current();
    }
  }, [chart, series, candles.length, probePrices]);

  const kickAxisSyncLoop = useCallback(
    (durationMs = 360) => {
      syncUntilRef.current = Math.max(syncUntilRef.current, performance.now() + durationMs);
      if (syncRafRef.current !== null) return;

      const tick = () => {
        checkAndRenderAxisSync();
        if (performance.now() < syncUntilRef.current) {
          syncRafRef.current = window.requestAnimationFrame(tick);
        } else {
          syncRafRef.current = null;
        }
      };
      syncRafRef.current = window.requestAnimationFrame(tick);
    },
    [checkAndRenderAxisSync]
  );

  useEffect(() => {
    if (!chart) return;
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement;

    const onVisibleRange = () => {
      checkAndRenderAxisSync();
      kickAxisSyncLoop(220);
    };

    chart.timeScale().subscribeVisibleLogicalRangeChange(onVisibleRange);

    if (!parent) {
      return () => {
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(onVisibleRange);
        if (syncRafRef.current !== null) {
          window.cancelAnimationFrame(syncRafRef.current);
          syncRafRef.current = null;
        }
      };
    }

    let pointerPressed = false;

    const onPointerDown = () => {
      pointerPressed = true;
      kickAxisSyncLoop(500);
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (!pointerPressed && ev.buttons === 0) return;
      kickAxisSyncLoop(400);
      queueMicrotask(checkAndRenderAxisSync);
    };

    const onPointerUp = () => {
      if (!pointerPressed) return;
      pointerPressed = false;
      kickAxisSyncLoop(380);
      queueMicrotask(checkAndRenderAxisSync);
    };

    const onWheelOrDblClick = () => {
      kickAxisSyncLoop(380);
      queueMicrotask(checkAndRenderAxisSync);
    };

    parent.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
    window.addEventListener('pointerup', onPointerUp, { capture: true, passive: true });
    window.addEventListener('pointercancel', onPointerUp, { capture: true, passive: true });
    parent.addEventListener('wheel', onWheelOrDblClick, { capture: true, passive: true });
    parent.addEventListener('dblclick', onWheelOrDblClick, { capture: true, passive: true });

    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onVisibleRange);
      parent.removeEventListener('pointerdown', onPointerDown, { capture: true });
      window.removeEventListener('pointermove', onPointerMove, { capture: true });
      window.removeEventListener('pointerup', onPointerUp, { capture: true });
      window.removeEventListener('pointercancel', onPointerUp, { capture: true });
      parent.removeEventListener('wheel', onWheelOrDblClick, { capture: true });
      parent.removeEventListener('dblclick', onWheelOrDblClick, { capture: true });
      if (syncRafRef.current !== null) {
        window.cancelAnimationFrame(syncRafRef.current);
        syncRafRef.current = null;
      }
    };
  }, [chart, checkAndRenderAxisSync, kickAxisSyncLoop]);

  const dragStateRef = useRef<{
    drawingId: string;
    mode: 'point' | 'move';
    pointIndex: number;
    startPointer: DrawingPoint;
    originalPoints: DrawingPoint[];
  } | null>(null);

  const dragOrderLineRef = useRef<{
    kind: 'alert' | 'sl' | 'tp';
    targetId: string;
  } | null>(null);

  useEffect(() => {
    onCanvasReady?.(canvasRef.current);
  }, [onCanvasReady]);

  useEffect(() => {
    setDraftPoints([]);
    setCursorPoint(null);
    setRulerStart(null);
    setRulerEnd(null);
    setIsBrushing(false);
    isBrushingRef.current = false;
    isErasingRef.current = false;
    activePointerIdRef.current = null;
    pointerDownInfoRef.current = null;
    brushPointsRef.current = [];
  }, [activeTool, symbol]);

  const candleIndexByTime = useMemo(() => {
    const map = new Map<number, number>();
    for (let i = 0; i < candles.length; i++) {
      map.set(candles[i].time, i);
    }
    return map;
  }, [candles]);

  const timeToX = useCallback(
    (time: number): number | null => {
      if (!chart || candles.length === 0) return null;
      const exactIdx = candleIndexByTime.get(time);
      if (exactIdx !== undefined) {
        const coord = chart.timeScale().logicalToCoordinate(exactIdx as Logical);
        return coord !== null ? Number(coord) : null;
      }

      const first = candles[0].time;
      const last = candles[candles.length - 1].time;

      let logical: number;
      if (time <= first) {
        logical = (time - first) / tfSec;
      } else if (time >= last) {
        logical = candles.length - 1 + (time - last) / tfSec;
      } else {
        let lo = 0;
        let hi = candles.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (candles[mid].time < time) lo = mid + 1;
          else hi = mid - 1;
        }
        const i0 = Math.max(0, hi);
        const i1 = Math.min(candles.length - 1, lo);
        const span = candles[i1].time - candles[i0].time;
        logical = span > 0 ? i0 + (time - candles[i0].time) / span : i0;
      }

      const coord = chart.timeScale().logicalToCoordinate(logical as Logical);
      return coord !== null ? Number(coord) : null;
    },
    [chart, candles, candleIndexByTime, tfSec]
  );

  const priceToY = useCallback(
    (price: number): number | null => {
      if (!series) return null;
      const coord = series.priceToCoordinate(price);
      return coord !== null ? Number(coord) : null;
    },
    [series]
  );

  const screenToData = useCallback(
    (x: number, y: number, applyMagnet = true): DrawingPoint | null => {
      if (!chart || !series || candles.length === 0) return null;
      const logical = chart.timeScale().coordinateToLogical(x);
      const price = series.coordinateToPrice(y);
      if (logical === null || price === null) return null;

      const idx = Number(logical);
      let time: number;
      if (idx <= 0) {
        time = candles[0].time + Math.round(idx) * tfSec;
      } else if (idx >= candles.length - 1) {
        time = candles[candles.length - 1].time + Math.round(idx - (candles.length - 1)) * tfSec;
      } else {
        const i0 = Math.floor(idx);
        const i1 = Math.min(candles.length - 1, i0 + 1);
        const frac = idx - i0;
        time = Math.round(candles[i0].time + frac * (candles[i1].time - candles[i0].time));
      }

      let snappedPrice = Number(price);
      if (applyMagnet && magnetMode) {
        const nearestIdx = Math.max(0, Math.min(candles.length - 1, Math.round(idx)));
        const c = candles[nearestIdx];
        if (c) {
          time = c.time;
          if (targetIndicatorId) {
            const indVal = snapValuesByTime?.get(c.time);
            if (indVal !== undefined) {
              const cy = series.priceToCoordinate(indVal);
              if (cy !== null && Math.abs(Number(cy) - y) < 36) {
                snappedPrice = indVal;
              }
            }
          } else {
            const ohlc = [c.open, c.high, c.low, c.close];
            let bestDist = Infinity;
            for (const candidate of ohlc) {
              const cy = series.priceToCoordinate(candidate);
              if (cy !== null) {
                const d = Math.abs(Number(cy) - y);
                if (d < bestDist && d < 36) {
                  bestDist = d;
                  snappedPrice = candidate;
                }
              }
            }
          }
        }
      }

      return { time, price: snappedPrice };
    },
    [chart, series, candles, tfSec, magnetMode, targetIndicatorId, snapValuesByTime]
  );

  const toScreen = useCallback(
    (pt: DrawingPoint): ScreenPoint | null => {
      const x = timeToX(pt.time);
      const y = priceToY(pt.price);
      if (x === null || y === null) return null;
      return { x, y };
    },
    [timeToX, priceToY]
  );

  const hitTestOrderLines = useCallback(
    (sy: number, touchFriendly = false): { kind: 'alert' | 'sl' | 'tp'; targetId: string } | null => {
      const tol = touchFriendly ? 18 : 6;
      if (chartSettings.showAlertsOnChart) {
        for (const a of alerts) {
          if (!a.active || a.symbol !== symbol) continue;
          const ay = priceToY(a.price);
          if (ay !== null && Math.abs(sy - ay) <= tol) {
            return { kind: 'alert', targetId: a.id };
          }
        }
      }
      if (chartSettings.showPositionsOnChart) {
        for (const pos of positions) {
          if (pos.symbol !== symbol) continue;
          if (pos.stopLoss) {
            const sly = priceToY(pos.stopLoss);
            if (sly !== null && Math.abs(sy - sly) <= tol) {
              return { kind: 'sl', targetId: pos.id };
            }
          }
          if (pos.takeProfit) {
            const tpy = priceToY(pos.takeProfit);
            if (tpy !== null && Math.abs(sy - tpy) <= tol) {
              return { kind: 'tp', targetId: pos.id };
            }
          }
        }
      }
      return null;
    },
    [
      alerts,
      positions,
      symbol,
      priceToY,
      chartSettings.showAlertsOnChart,
      chartSettings.showPositionsOnChart,
    ]
  );

  const hitTestDrawings = useCallback(
    (
      sx: number,
      sy: number,
      ignoreGlobalLock = false,
      touchFriendly = false
    ): { id: string; mode: 'point' | 'move'; pointIndex: number } | null => {
      if (!drawingsVisible || (!ignoreGlobalLock && drawingsLocked)) return null;
      const p = { x: sx, y: sy };
      const ptTol = touchFriendly ? 24 : 9;
      const lineTol = touchFriendly ? 20 : 7;
      const segTol = touchFriendly ? 20 : 8;

      for (let i = symbolDrawings.length - 1; i >= 0; i--) {
        const d = symbolDrawings[i];
        if (d.visible === false) continue;
        if (!ignoreGlobalLock && d.locked) continue;

        const screenPts = d.points.map(toScreen);
        if (screenPts.some((sp) => sp === null)) continue;
        const pts = screenPts as ScreenPoint[];

        for (let pi = 0; pi < pts.length; pi++) {
          if (Math.hypot(p.x - pts[pi].x, p.y - pts[pi].y) <= ptTol) {
            return { id: d.id, mode: 'point', pointIndex: pi };
          }
        }

        if (d.type === 'hline' && pts[0]) {
          if (Math.abs(p.y - pts[0].y) <= lineTol) return { id: d.id, mode: 'move', pointIndex: 0 };
        } else if (d.type === 'hray' && pts[0]) {
          if (p.x >= pts[0].x - lineTol && Math.abs(p.y - pts[0].y) <= lineTol) {
            return { id: d.id, mode: 'move', pointIndex: 0 };
          }
        } else if (d.type === 'vline' && pts[0]) {
          if (Math.abs(p.x - pts[0].x) <= lineTol) return { id: d.id, mode: 'move', pointIndex: 0 };
        } else if (d.type === 'cross_line' && pts[0]) {
          if (Math.abs(p.x - pts[0].x) <= lineTol || Math.abs(p.y - pts[0].y) <= lineTol) {
            return { id: d.id, mode: 'move', pointIndex: 0 };
          }
        } else if (d.type === 'price_label' && pts[0]) {
          if (p.x >= pts[0].x - 14 && p.x <= pts[0].x + 120 && Math.abs(p.y - pts[0].y) <= Math.max(14, lineTol)) {
            return { id: d.id, mode: 'move', pointIndex: 0 };
          }
        } else if (d.type === 'text' && pts[0]) {
          if (p.x >= pts[0].x - 12 && p.x <= pts[0].x + 160 && p.y >= pts[0].y - 24 && p.y <= pts[0].y + 14) {
            return { id: d.id, mode: 'move', pointIndex: 0 };
          }
        } else if (d.type === 'ray' && pts.length >= 2) {
          const dx = pts[1].x - pts[0].x;
          const dy = pts[1].y - pts[0].y;
          const scale = Math.max(width, height) * 2;
          const len = Math.hypot(dx, dy) || 1;
          const farPt = { x: pts[0].x + (dx / len) * scale, y: pts[0].y + (dy / len) * scale };
          if (distToSegment(p, pts[0], farPt) <= lineTol) return { id: d.id, mode: 'move', pointIndex: 0 };
        } else if ((d.type === 'extended_line' || d.extendLeft || d.extendRight) && pts.length >= 2) {
          const dx = pts[1].x - pts[0].x;
          const dy = pts[1].y - pts[0].y;
          const scale = Math.max(width, height) * 2;
          const len = Math.hypot(dx, dy) || 1;
          const pA =
            d.type === 'extended_line' || d.extendLeft
              ? { x: pts[0].x - (dx / len) * scale, y: pts[0].y - (dy / len) * scale }
              : pts[0];
          const pB =
            d.type === 'extended_line' || d.extendRight
              ? { x: pts[0].x + (dx / len) * scale, y: pts[0].y + (dy / len) * scale }
              : pts[1];
          if (distToSegment(p, pA, pB) <= lineTol) return { id: d.id, mode: 'move', pointIndex: 0 };
        } else if (
          (d.type === 'rect' ||
            d.type === 'fib' ||
            d.type === 'gann_box' ||
            d.type === 'date_price_range' ||
            d.type === 'ellipse' ||
            d.type === 'regression_channel' ||
            d.type === 'fib_timezone' ||
            d.type === 'fib_fan' ||
            d.type === 'fib_arc') &&
          pts.length >= 2
        ) {
          const minX = Math.min(pts[0].x, pts[1].x);
          const maxX = Math.max(pts[0].x, pts[1].x);
          const minY = Math.min(pts[0].y, pts[1].y);
          const maxY = Math.max(pts[0].y, pts[1].y);
          const boxPad = touchFriendly ? 16 : 8;
          if (p.x >= minX - boxPad && p.x <= maxX + boxPad && p.y >= minY - boxPad && p.y <= maxY + boxPad) {
            return { id: d.id, mode: 'move', pointIndex: 0 };
          }
        } else if ((d.type === 'long_pos' || d.type === 'short_pos') && pts.length >= 3) {
          const minX = Math.min(pts[0].x, pts[1].x);
          const maxX = Math.max(pts[0].x, pts[1].x);
          const minY = Math.min(pts[0].y, pts[1].y, pts[2].y);
          const maxY = Math.max(pts[0].y, pts[1].y, pts[2].y);
          const boxPad = touchFriendly ? 14 : 6;
          if (p.x >= minX - boxPad && p.x <= maxX + boxPad && p.y >= minY - boxPad && p.y <= maxY + boxPad) {
            return { id: d.id, mode: 'move', pointIndex: 0 };
          }
        } else if (pts.length >= 2) {
          for (let j = 0; j < pts.length - 1; j++) {
            if (distToSegment(p, pts[j], pts[j + 1]) <= segTol) {
              return { id: d.id, mode: 'move', pointIndex: 0 };
            }
          }
          if (d.type === 'triangle' && pts.length >= 3 && distToSegment(p, pts[2], pts[0]) <= segTol) {
            return { id: d.id, mode: 'move', pointIndex: 0 };
          }
        }
      }
      return null;
    },
    [drawingsVisible, drawingsLocked, symbolDrawings, toScreen, width, height]
  );

  useEffect(() => {
    onHitTestExpose?.((x, y) => hitTestDrawings(x, y, true, true)?.id ?? null);
  }, [onHitTestExpose, hitTestDrawings]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement;
    if (!parent) return;

    let probeRaf: number | null = null;
    let lastClientX = 0;
    let lastClientY = 0;

    const runProbe = () => {
      probeRaf = null;
      if (activeTool !== 'cursor' || dragStateRef.current || dragOrderLineRef.current) return;
      const rect = parent.getBoundingClientRect();
      const x = lastClientX - rect.left;
      const y = lastClientY - rect.top;
      const hit = hitTestDrawings(x, y);
      if (hit) {
        setHoverInteractive((prev) => (prev ? prev : true));
        setHoverLineDrag((prev) => (prev ? false : prev));
        return;
      }
      const hasLineHit = Boolean(hitTestOrderLines(y));
      setHoverInteractive((prev) => (prev ? false : prev));
      setHoverLineDrag((prev) => (prev === hasLineHit ? prev : hasLineHit));
    };

    const onProbeMove = (ev: MouseEvent) => {
      if (activeTool !== 'cursor' || dragStateRef.current || dragOrderLineRef.current) return;
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      if (probeRaf === null) {
        probeRaf = window.requestAnimationFrame(runProbe);
      }
    };

    parent.addEventListener('mousemove', onProbeMove, { passive: true });
    return () => {
      parent.removeEventListener('mousemove', onProbeMove);
      if (probeRaf !== null) window.cancelAnimationFrame(probeRaf);
    };
  }, [activeTool, hitTestDrawings, hitTestOrderLines]);

  const crosshairPxRef = useRef<{ x: number; y: number } | null>(null);
  const crosshairDrawRef = useRef<() => void>(() => {});
  const crosshairRafRef = useRef<number | null>(null);
  const activeToolRef = useRef(activeTool);
  const hoverInteractiveRef = useRef(hoverInteractive);
  const hoverLineDragRef = useRef(hoverLineDrag);
  const chartSettingsRef = useRef(chartSettings);

  activeToolRef.current = activeTool;
  hoverInteractiveRef.current = hoverInteractive;
  hoverLineDragRef.current = hoverLineDrag;
  chartSettingsRef.current = chartSettings;

  const scheduleCrosshairDraw = useCallback(() => {
    if (crosshairRafRef.current !== null) return;
    crosshairRafRef.current = window.requestAnimationFrame(() => {
      crosshairRafRef.current = null;
      crosshairDrawRef.current();
    });
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement;
    if (!parent) return;

    const onCrosshairMove = (ev: PointerEvent) => {
      const rect = parent.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;

      const overlayOwnsPointer =
        activeToolRef.current !== 'cursor' ||
        dragStateRef.current !== null ||
        dragOrderLineRef.current !== null ||
        hoverInteractiveRef.current ||
        hoverLineDragRef.current;

      if (!overlayOwnsPointer) {
        if (crosshairPxRef.current !== null) {
          crosshairPxRef.current = null;
          scheduleCrosshairDraw();
        }
        return;
      }

      crosshairPxRef.current = { x, y };

      if (chart && series && candles.length > 0) {
        const logical = chart.timeScale().coordinateToLogical(x);
        const rawPrice = series.coordinateToPrice(y);
        if (logical !== null && rawPrice !== null) {
          const idx = Math.max(0, Math.min(candles.length - 1, Math.round(Number(logical))));
          const barTime = candles[idx]?.time;
          let targetPrice = Number(rawPrice);

          if (magnetMode && activeToolRef.current !== 'cursor') {
            const snapped = screenToData(x, y, true);
            if (snapped) {
              targetPrice = snapped.price;
              const snappedY = series.priceToCoordinate(snapped.price);
              if (snappedY !== null) {
                crosshairPxRef.current = { x, y: Number(snappedY) };
              }
            }
          }

          if (barTime !== undefined) {
            try {
              chart.setCrosshairPosition(targetPrice, barTime as UTCTimestamp, series);
            } catch {
              // ignore out-of-range
            }
          }
        }
      }

      scheduleCrosshairDraw();
    };

    const onCrosshairLeave = () => {
      const hadCrosshair = crosshairPxRef.current !== null;
      crosshairPxRef.current = null;
      if (hadCrosshair) scheduleCrosshairDraw();
      if (
        chart &&
        (activeToolRef.current !== 'cursor' ||
          dragStateRef.current !== null ||
          dragOrderLineRef.current !== null)
      ) {
        try {
          chart.clearCrosshairPosition();
        } catch {
          // ignore
        }
      }
    };

    parent.addEventListener('pointermove', onCrosshairMove, { capture: true, passive: true });
    parent.addEventListener('pointerleave', onCrosshairLeave, { passive: true });
    return () => {
      parent.removeEventListener('pointermove', onCrosshairMove, { capture: true });
      parent.removeEventListener('pointerleave', onCrosshairLeave);
      if (crosshairRafRef.current !== null) {
        window.cancelAnimationFrame(crosshairRafRef.current);
        crosshairRafRef.current = null;
      }
    };
  }, [chart, series, candles, magnetMode, screenToData, scheduleCrosshairDraw]);

  const finishToolUsage = useCallback(() => {
    if (!stayInDrawingMode) {
      setActiveTool('cursor');
    }
  }, [stayInDrawingMode, setActiveTool]);

  const renderFnRef = useRef<() => void>(() => {});
  const renderRafRef = useRef<number | null>(null);

  const scheduleRender = useCallback(() => {
    if (renderRafRef.current !== null) return;
    renderRafRef.current = window.requestAnimationFrame(() => {
      renderRafRef.current = null;
      renderFnRef.current();
    });
  }, []);

  useEffect(() => {
    if (!chart) return;
    const onVisibleRangeSync = () => {
      // Immediate draw for 0-frame horizontal pan + rAF follow-up for Y auto-scale settling
      renderFnRef.current();
      scheduleRender();
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(onVisibleRangeSync);
    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onVisibleRangeSync);
      if (renderRafRef.current !== null) {
        window.cancelAnimationFrame(renderRafRef.current);
        renderRafRef.current = null;
      }
    };
  }, [chart, scheduleRender]);

  const render = useCallback(() => {
    renderFnRef.current = render;
    const canvas = canvasRef.current;
    if (!canvas || width <= 0 || height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }

    syncRenderFnRef.current = render;

    if (chart && series && probePrices && candles.length > 0) {
      const yLoRaw = series.priceToCoordinate(probePrices.lo);
      const yHiRaw = series.priceToCoordinate(probePrices.hi);
      const x0Raw = chart.timeScale().logicalToCoordinate(0 as Logical);
      const x1Raw = chart.timeScale().logicalToCoordinate((candles.length - 1) as Logical);
      syncLastCoordsRef.current = {
        yLo: yLoRaw !== null ? Number(yLoRaw) : null,
        yHi: yHiRaw !== null ? Number(yHiRaw) : null,
        x0: x0Raw !== null ? Number(x0Raw) : null,
        x1: x1Raw !== null ? Number(x1Raw) : null,
      };
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const isLeftScale = chartSettings.priceScalePosition === 'left';
    const plotLeft = isLeftScale ? 70 : 0;
    const plotRight = isLeftScale ? width : Math.max(0, width - 70);
    const chartPlotWidth = Math.max(0, plotRight - plotLeft);

    crosshairDrawRef.current = render;

    const ch = crosshairPxRef.current;
    const showOverlayCrosshair =
      ch !== null &&
      (activeToolRef.current !== 'cursor' ||
        dragStateRef.current !== null ||
        dragOrderLineRef.current !== null ||
        hoverInteractiveRef.current ||
        hoverLineDragRef.current);

    if (showOverlayCrosshair && ch) {
      const plotBottom = Math.max(0, height - 26);
      if (ch.x >= plotLeft && ch.x <= plotRight && ch.y >= 0 && ch.y <= plotBottom) {
        const chSettings = chartSettingsRef.current;
        ctx.save();
        ctx.beginPath();
        ctx.rect(plotLeft, 0, chartPlotWidth, plotBottom);
        ctx.clip();

        ctx.strokeStyle = chSettings.crosshairColor || 'rgba(148, 163, 184, 0.72)';
        ctx.lineWidth = 1;
        if (chSettings.crosshairStyle === 'dotted') ctx.setLineDash([2, 3]);
        else if (chSettings.crosshairStyle === 'solid') ctx.setLineDash([]);
        else ctx.setLineDash([5, 4]);

        const px = Math.round(ch.x) + 0.5;
        const py = Math.round(ch.y) + 0.5;

        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, plotBottom);
        ctx.moveTo(plotLeft, py);
        ctx.lineTo(plotRight, py);
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.restore();
      }
    }

    // -----------------------------------------------------------------------
    // 0. FOOTPRINT ORDER FLOW (Bid x Ask, Candle POC, Imbalances, Delta)
    // -----------------------------------------------------------------------
    if (!targetIndicatorId && chartStyle === 'footprint' && chart && candles.length > 0) {
      const range = chart.timeScale().getVisibleLogicalRange();
      const fromIdx = range ? Math.max(0, Math.floor(range.from) - 1) : Math.max(0, candles.length - 30);
      const toIdx = range ? Math.min(candles.length - 1, Math.ceil(range.to) + 1) : candles.length - 1;
      const visibleCount = Math.max(1, toIdx - fromIdx + 1);
      const barPx = chartPlotWidth / visibleCount;
      const fpStep = computeFootprintStep(
        candles.slice(fromIdx, toIdx + 1),
        minMove,
        footprintConfig.rowTicksMultiplier
      );

      ctx.save();
      ctx.beginPath();
      ctx.rect(plotLeft, 0, chartPlotWidth, height - 26);
      ctx.clip();

      for (let idx = fromIdx; idx <= toIdx; idx++) {
        const c = candles[idx];
        const xCenter = chart.timeScale().logicalToCoordinate(idx as Logical);
        if (xCenter === null) continue;
        const cx = Number(xCenter);
        if (cx < plotLeft - 40 || cx > plotRight + 40) continue;

        const fp = buildCandleFootprint(
          c,
          fpStep,
          footprintConfig,
          orderFlowMap?.get(c.time)
        );
        const cellW = Math.min(44, Math.max(18, barPx * 0.42));

        const yHigh = priceToY(c.high);
        const yLow = priceToY(c.low);
        const yOpen = priceToY(c.open);
        const yClose = priceToY(c.close);

        // Draw crisp thin candle spine & open/close bar
        if (yHigh !== null && yLow !== null) {
          ctx.strokeStyle = c.close >= c.open ? '#089981' : '#F23645';
          ctx.lineWidth = barPx >= 46 ? 2 : 1.5;
          ctx.beginPath();
          ctx.moveTo(cx, yHigh);
          ctx.lineTo(cx, yLow);
          ctx.stroke();

          if (yOpen !== null && yClose !== null) {
            ctx.fillStyle = c.close >= c.open ? '#089981' : '#F23645';
            ctx.fillRect(cx - 2, Math.min(yOpen, yClose), 4, Math.max(2, Math.abs(yClose - yOpen)));
          }
        }

        if (barPx >= 44) {
          const maxRowVol = Math.max(...fp.rows.map((r) => r.bidVol + r.askVol), 1);

          for (const row of fp.rows) {
            const yTop = priceToY(row.price + fpStep);
            const yBot = priceToY(row.price);
            if (yTop === null || yBot === null) continue;
            const rowH = Math.max(9, Math.abs(yBot - yTop) - 1);
            const ry = Math.min(yTop, yBot);
            if (rowH < 8) continue;

            // Left Bid Box
            const bidFillW = (row.bidVol / maxRowVol) * cellW;
            ctx.fillStyle = 'rgba(242, 54, 69, 0.22)';
            ctx.fillRect(cx - 3 - bidFillW, ry, bidFillW, rowH);

            // Right Ask Box
            const askFillW = (row.askVol / maxRowVol) * cellW;
            ctx.fillStyle = 'rgba(8, 153, 129, 0.22)';
            ctx.fillRect(cx + 3, ry, askFillW, rowH);

            // Candle POC Box Highlight
            if (footprintConfig.showPOC && row.price === fp.pocPrice) {
              ctx.strokeStyle = '#F59E0B';
              ctx.lineWidth = 1.25;
              ctx.strokeRect(cx - 3 - cellW, ry, cellW * 2 + 6, rowH);
            }

            // Bid x Ask Volume Labels
            ctx.font = '600 9px "JetBrains Mono", monospace';
            const bidText = fmtVolShort(row.bidVol);
            const askText = fmtVolShort(row.askVol);

            ctx.fillStyle = row.bidImbalance ? '#FF4D6D' : '#FCA5A5';
            ctx.textAlign = 'right';
            ctx.fillText(bidText, cx - 5, ry + rowH / 2 + 3);

            ctx.fillStyle = row.askImbalance ? '#00F5D4' : '#6EE7B7';
            ctx.textAlign = 'left';
            ctx.fillText(askText, cx + 5, ry + rowH / 2 + 3);
          }

          if (footprintConfig.showDeltaSummary && yLow !== null) {
            const isPos = fp.delta >= 0;
            const dStr = `${isPos ? '+' : '-'}${fmtVolShort(Math.abs(fp.delta))}`;
            ctx.font = '700 9px "JetBrains Mono", monospace';
            ctx.textAlign = 'center';
            ctx.fillStyle = isPos ? '#00D4AA' : '#F23645';
            ctx.fillText(dStr, cx, Math.min(height - 30, yLow + 12));
          }
          ctx.textAlign = 'left';
        } else if (barPx >= 16 && footprintConfig.showPOC) {
          const pocY = priceToY(fp.pocPrice);
          if (pocY !== null) {
            ctx.fillStyle = '#F59E0B';
            ctx.fillRect(cx - 4, pocY - 1.5, 8, 3);
          }
        }
      }

      ctx.restore();
    }

    // -----------------------------------------------------------------------
    // 1. SESSIONS / KILLZONES & DAILY OPEN
    // -----------------------------------------------------------------------
    if (!targetIndicatorId && smartOverlays.showSessions && tfSec < 14400 && candles.length > 0) {
      ctx.save();
      let prevBucket = '';
      let bandStartX: number | null = null;

      const drawSessionBand = (x1: number, x2: number, sess: string) => {
        const w = Math.max(2, x2 - x1);
        if (sess === 'ASIA') ctx.fillStyle = 'rgba(99, 102, 241, 0.06)';
        else if (sess === 'LONDON') ctx.fillStyle = 'rgba(6, 182, 212, 0.07)';
        else if (sess === 'NY') ctx.fillStyle = 'rgba(245, 158, 11, 0.07)';
        else return;
        ctx.fillRect(x1, 0, w, height);
        ctx.font = '700 9px Inter, sans-serif';
        ctx.fillStyle =
          sess === 'ASIA' ? '#818CF8' : sess === 'LONDON' ? '#22D3EE' : '#FBBF24';
        if (w > 24) ctx.fillText(sess, x1 + 4, height - 34);
      };

      const getSess = (utcHour: number) => {
        if (utcHour >= 0 && utcHour < 7) return 'ASIA';
        if (utcHour >= 7 && utcHour < 13) return 'LONDON';
        if (utcHour >= 13 && utcHour < 21) return 'NY';
        return '';
      };

      for (let i = Math.max(0, candles.length - 260); i < candles.length; i++) {
        const c = candles[i];
        const hr = new Date(c.time * 1000).getUTCHours();
        const s = getSess(hr);
        const x = timeToX(c.time);
        if (x === null) continue;
        if (s !== prevBucket) {
          if (prevBucket && bandStartX !== null) drawSessionBand(bandStartX, x, prevBucket);
          prevBucket = s;
          bandStartX = x;
        }
        if (i === candles.length - 1 && prevBucket && bandStartX !== null) {
          drawSessionBand(bandStartX, x + 6, prevBucket);
        }
      }
      ctx.restore();
    }

    if (!targetIndicatorId && smartOverlays.showDailyOpen && candles.length > 0) {
      const latestDay = Math.floor(candles[candles.length - 1].time / 86400);
      const dayOpenBar = candles.find((c) => Math.floor(c.time / 86400) === latestDay);
      if (dayOpenBar) {
        const x0 = timeToX(dayOpenBar.time);
        const y0 = priceToY(dayOpenBar.open);
        if (x0 !== null && y0 !== null) {
          ctx.save();
          ctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
          ctx.lineWidth = 1.2;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(Math.max(plotLeft, x0), y0);
          ctx.lineTo(plotRight, y0);
          ctx.stroke();
          ctx.font = '700 9px "JetBrains Mono", monospace';
          ctx.fillStyle = '#38BDF8';
          ctx.fillText(`DO ${formatPrice(dayOpenBar.open, precision)}`, plotRight - 115, y0 - 4);
          ctx.restore();
        }
      }
    }

    // -----------------------------------------------------------------------
    // 2. SMART OVERLAYS (VPVR, FVG, Auto S/R, BOS/CHoCH)
    // -----------------------------------------------------------------------
    if (!targetIndicatorId && vpvrData && smartOverlays.showVPVR) {
      const maxBarW = Math.min(130, chartPlotWidth * 0.22);
      const rightEdge = plotRight - 2;
      const vahY = priceToY(vpvrData.vahPrice);
      const valY = priceToY(vpvrData.valPrice);
      const pocY = priceToY(vpvrData.pocPrice);

      if (vahY !== null && valY !== null) {
        ctx.fillStyle = 'rgba(41, 98, 255, 0.055)';
        ctx.fillRect(plotLeft, Math.min(vahY, valY), chartPlotWidth, Math.abs(valY - vahY));
      }

      for (const bin of vpvrData.bins) {
        const yTop = priceToY(bin.priceHigh);
        const yBot = priceToY(bin.priceLow);
        if (yTop === null || yBot === null) continue;
        const barH = Math.max(1.5, Math.abs(yBot - yTop) - 1);
        const y = Math.min(yTop, yBot);
        const totalW = (bin.totalVolume / Math.max(vpvrData.maxVolume, 1)) * maxBarW;
        const buyW = totalW * (bin.buyVolume / Math.max(bin.totalVolume, 1));
        const sellW = totalW - buyW;

        ctx.fillStyle = 'rgba(8, 153, 129, 0.34)';
        ctx.fillRect(rightEdge - totalW, y, buyW, barH);
        ctx.fillStyle = 'rgba(242, 54, 69, 0.34)';
        ctx.fillRect(rightEdge - sellW, y, sellW, barH);
      }

      if (pocY !== null) {
        ctx.save();
        ctx.strokeStyle = '#F59E0B';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 3]);
        ctx.beginPath();
        ctx.moveTo(plotLeft, pocY);
        ctx.lineTo(plotRight, pocY);
        ctx.stroke();
        ctx.font = '700 10px "JetBrains Mono", monospace';
        ctx.fillStyle = '#F59E0B';
        ctx.fillText(`POC ${formatPrice(vpvrData.pocPrice, precision)}`, plotLeft + 10, pocY - 4);
        ctx.restore();
      }
    }

    if (!targetIndicatorId && structureData) {
      if (smartOverlays.showFVG) {
        for (const fvg of structureData.fvgs) {
          const x1 = timeToX(fvg.timeStart);
          const x2 = timeToX(fvg.timeEnd);
          const y1 = priceToY(fvg.top);
          const y2 = priceToY(fvg.bottom);
          if (x1 === null || x2 === null || y1 === null || y2 === null) continue;
          const top = Math.min(y1, y2);
          const h = Math.max(2, Math.abs(y2 - y1));
          ctx.fillStyle =
            fvg.direction === 'bull' ? 'rgba(0, 212, 170, 0.12)' : 'rgba(242, 54, 69, 0.12)';
          ctx.strokeStyle =
            fvg.direction === 'bull' ? 'rgba(0, 212, 170, 0.45)' : 'rgba(242, 54, 69, 0.45)';
          ctx.lineWidth = 1;
          ctx.fillRect(x1, top, Math.max(24, x2 - x1), h);
          ctx.strokeRect(x1, top, Math.max(24, x2 - x1), h);
          ctx.font = '600 9px Inter, sans-serif';
          ctx.fillStyle = fvg.direction === 'bull' ? '#00D4AA' : '#F23645';
          ctx.fillText('FVG', x1 + 4, top + 10);
        }
      }

      if (smartOverlays.showAutoSR) {
        ctx.save();
        for (const lvl of structureData.srLevels) {
          const y = priceToY(lvl.price);
          if (y === null) continue;
          const col = lvl.kind === 'support' ? '#089981' : '#F23645';
          ctx.strokeStyle = `${col}88`;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 4]);
          ctx.beginPath();
          ctx.moveTo(plotLeft, y);
          ctx.lineTo(plotRight, y);
          ctx.stroke();
          ctx.font = '600 9px "JetBrains Mono", monospace';
          ctx.fillStyle = col;
          ctx.fillText(
            `${lvl.kind === 'support' ? 'SUP' : 'RES'} ${formatPrice(lvl.price, precision)}`,
            plotRight - 135,
            y - 3
          );
        }
        ctx.restore();
      }

      if (smartOverlays.showAutoTrendlines) {
        ctx.save();
        for (const tl of structureData.trendlines) {
          const p1 = toScreen({ time: tl.t1, price: tl.p1 });
          const p2 = toScreen({ time: tl.t2, price: tl.p2 });
          if (!p1 || !p2) continue;
          const dx = p2.x - p1.x;
          const dy = p2.y - p1.y;
          const len = Math.hypot(dx, dy) || 1;
          ctx.strokeStyle = tl.kind === 'support' ? '#00D4AA' : '#F59E0B';
          ctx.lineWidth = 1.4;
          ctx.setLineDash([6, 4]);
          ctx.beginPath();
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p1.x + (dx / len) * (width * 0.9), p1.y + (dy / len) * (width * 0.9));
          ctx.stroke();
        }
        ctx.restore();
      }

      if (smartOverlays.showMarketStructure) {
        ctx.save();
        for (const br of structureData.breaks) {
          const x1 = timeToX(br.timeStart);
          const x2 = timeToX(br.timeEnd);
          const y = priceToY(br.price);
          if (x1 === null || x2 === null || y === null) continue;
          const col = br.direction === 'bull' ? '#089981' : '#F23645';
          ctx.strokeStyle = col;
          ctx.lineWidth = 1.25;
          ctx.setLineDash(br.type === 'BOS' ? [4, 3] : []);
          ctx.beginPath();
          ctx.moveTo(x1, y);
          ctx.lineTo(x2, y);
          ctx.stroke();
          ctx.font = '700 9px Inter, sans-serif';
          ctx.fillStyle = col;
          ctx.fillText(br.type, (x1 + x2) / 2 - 10, br.direction === 'bull' ? y - 3 : y + 10);
        }

        for (const pv of structureData.pivots) {
          const sp = toScreen({ time: pv.time, price: pv.price });
          if (!sp) continue;
          const isHigh = pv.kind === 'high';
          ctx.font = '700 9px "JetBrains Mono", monospace';
          ctx.fillStyle = pv.label === 'HH' || pv.label === 'HL' ? '#00D4AA' : '#F23645';
          ctx.fillText(pv.label, sp.x - 8, isHigh ? sp.y - 6 : sp.y + 12);
        }
        ctx.restore();
      }
    }

    // -----------------------------------------------------------------------
    // 3. RSI DIVERGENCE PRO RENDERER (With Clutter Control)
    // -----------------------------------------------------------------------
    if (!targetIndicatorId && showRsiDivOverlay && rsiDivSignals.length > 0) {
      ctx.save();
      for (const sig of rsiDivSignals) {
        const sp1 = toScreen({ time: sig.p1Time, price: sig.p1Price });
        const sp2 = toScreen({ time: sig.p2Time, price: sig.p2Price });
        if (!sp1 || !sp2) continue;

        const isBull = sig.direction === 'bull';
        const baseColor =
          sig.kind === 'regular'
            ? isBull
              ? '#00D4AA'
              : '#F23645'
            : sig.kind === 'exaggerated'
            ? '#F59E0B'
            : '#A855F7';

        ctx.strokeStyle = baseColor;
        ctx.lineWidth = 2;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(sp1.x, sp1.y);
        ctx.lineTo(sp2.x, sp2.y);
        ctx.stroke();

        const shortKind =
          sig.kind === 'regular' ? 'REG' : sig.kind === 'exaggerated' ? 'EXAG' : 'HID';
        const badgeText = `${shortKind} ${isBull ? 'BULL' : 'BEAR'}`;
        ctx.font = '700 9px Inter, sans-serif';
        const bw = ctx.measureText(badgeText).width + 10;
        const by = isBull ? sp2.y + 8 : sp2.y - 22;
        ctx.fillStyle = baseColor;
        ctx.beginPath();
        ctx.roundRect(sp2.x - bw / 2, by, bw, 15, 4);
        ctx.fill();
        ctx.fillStyle = '#0B0E14';
        ctx.fillText(badgeText, sp2.x - bw / 2 + 5, by + 10.5);

        if ((sig.kind === 'regular' || sig.kind === 'exaggerated') && sig.trendline) {
          const tl1 = toScreen({ time: sig.trendline.t1, price: sig.trendline.p1 });
          const tl2 = toScreen({ time: sig.trendline.t2, price: sig.trendline.p2 });
          if (tl1 && tl2) {
            ctx.strokeStyle = '#38BDF8';
            ctx.lineWidth = 1.4;
            ctx.setLineDash([5, 3]);
            ctx.beginPath();
            ctx.moveTo(tl1.x, tl1.y);
            ctx.lineTo(tl2.x, tl2.y);
            ctx.stroke();
            ctx.setLineDash([]);
          }
        }

        if (sig.kind === 'hidden' && sig.fibSetup) {
          const fx1 = timeToX(sig.fibSetup.startTime);
          const fx2 = timeToX(sig.fibSetup.endTime);
          const gTopY = priceToY(sig.fibSetup.goldenTop);
          const gBotY = priceToY(sig.fibSetup.goldenBot);
          const gMidY = priceToY(sig.fibSetup.goldenMid);
          const hiY = priceToY(sig.fibSetup.prevHigh);
          const loY = priceToY(sig.fibSetup.prevLow);

          if (fx1 !== null && fx2 !== null && gTopY !== null && gBotY !== null) {
            const boxX = Math.min(fx1, fx2);
            const boxW = Math.max(70, Math.abs(fx2 - fx1));

            if (hiY !== null && loY !== null) {
              ctx.strokeStyle = 'rgba(168, 85, 247, 0.35)';
              ctx.lineWidth = 1;
              ctx.setLineDash([2, 3]);
              ctx.beginPath();
              ctx.moveTo(boxX, hiY);
              ctx.lineTo(boxX + boxW, hiY);
              ctx.moveTo(boxX, loY);
              ctx.lineTo(boxX + boxW, loY);
              ctx.stroke();
              ctx.setLineDash([]);
            }

            const gTop = Math.min(gTopY, gBotY);
            const gH = Math.max(4, Math.abs(gBotY - gTopY));
            ctx.fillStyle = 'rgba(245, 158, 11, 0.22)';
            ctx.fillRect(boxX, gTop, boxW, gH);
            ctx.strokeStyle = '#F59E0B';
            ctx.lineWidth = 1;
            ctx.strokeRect(boxX, gTop, boxW, gH);

            if (gMidY !== null) {
              ctx.font = '700 9px "JetBrains Mono", monospace';
              ctx.fillStyle = '#FBBF24';
              ctx.fillText(
                `0.618 GOLDEN ${formatPrice(sig.fibSetup.goldenMid, precision)}`,
                boxX + 4,
                gMidY - 3
              );
            }
          }
        }

        const ep = toScreen({ time: sig.entryTime, price: sig.entryPrice });
        const slY = priceToY(sig.stopLoss);
        const tpY = priceToY(sig.takeProfit);

        if (ep && sig.valid) {
          ctx.fillStyle = isBull ? '#089981' : '#F23645';
          const tag =
            sig.kind === 'hidden'
              ? `GOLDEN ${isBull ? 'BUY' : 'SELL'}`
              : `VALID ${shortKind} ${isBull ? 'BUY' : 'SELL'}`;
          ctx.font = '700 9px Inter, sans-serif';
          const tw = ctx.measureText(tag).width + 10;
          const ty = isBull ? ep.y + 14 : ep.y - 26;
          ctx.beginPath();
          ctx.roundRect(ep.x - tw / 2, ty, tw, 16, 4);
          ctx.fill();
          ctx.fillStyle = '#FFFFFF';
          ctx.fillText(tag, ep.x - tw / 2 + 5, ty + 11);

          if (slY !== null) {
            ctx.strokeStyle = '#F23645';
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.moveTo(ep.x, slY);
            ctx.lineTo(ep.x + 48, slY);
            ctx.stroke();
            ctx.font = '700 9px "JetBrains Mono", monospace';
            ctx.fillStyle = '#F23645';
            ctx.fillText('SL', ep.x + 50, slY + 3);
          }
          if (tpY !== null) {
            ctx.strokeStyle = '#089981';
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.moveTo(ep.x, tpY);
            ctx.lineTo(ep.x + 48, tpY);
            ctx.stroke();
            ctx.font = '700 9px "JetBrains Mono", monospace';
            ctx.fillStyle = '#089981';
            ctx.fillText('TP', ep.x + 50, tpY + 3);
          }
        }
      }
      ctx.restore();
    }

    // -----------------------------------------------------------------------
    // 4. BACKTESTER TRADE MARKERS
    // -----------------------------------------------------------------------
    if (!targetIndicatorId && showBacktestOnChart && backtestTrades.length > 0) {
      ctx.save();
      for (const bt of backtestTrades) {
        const ent = toScreen({ time: bt.entryTime, price: bt.entryPrice });
        const ext = toScreen({ time: bt.exitTime, price: bt.exitPrice });
        if (ent) {
          const isBuy = bt.side === 'buy';
          ctx.fillStyle = isBuy ? '#00D4AA' : '#F23645';
          ctx.beginPath();
          if (isBuy) {
            ctx.moveTo(ent.x, ent.y + 6);
            ctx.lineTo(ent.x - 5, ent.y + 15);
            ctx.lineTo(ent.x + 5, ent.y + 15);
          } else {
            ctx.moveTo(ent.x, ent.y - 6);
            ctx.lineTo(ent.x - 5, ent.y - 15);
            ctx.lineTo(ent.x + 5, ent.y - 15);
          }
          ctx.closePath();
          ctx.fill();
        }
        if (ent && ext) {
          ctx.strokeStyle = bt.pnlUsd >= 0 ? 'rgba(0,212,170,0.45)' : 'rgba(242,54,69,0.45)';
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(ent.x, ent.y);
          ctx.lineTo(ext.x, ext.y);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }
      ctx.restore();
    }

    // -----------------------------------------------------------------------
    // 5. 43 INTERACTIVE USER DRAWINGS
    // -----------------------------------------------------------------------
    const drawSingle = (
      type: Exclude<DrawingToolType, 'cursor' | 'eraser'>,
      ptsData: DrawingPoint[],
      color: string,
      lineWidth: number,
      lineStyle: 'solid' | 'dashed' | 'dotted',
      isSelected: boolean,
      obj?: Partial<DrawingObject>
    ) => {
      const screenPts = ptsData.map(toScreen);
      if (screenPts.some((s) => s === null)) return;
      const pts = screenPts as ScreenPoint[];

      const strokeOp = obj?.opacity ?? 100;
      const strokeCol = hexWithOpacity(color, strokeOp);
      const fillBase = obj?.fillColor ?? color;
      const fillOp = obj?.showFill === false ? 0 : obj?.fillOpacity ?? 15;
      const fillCol = hexWithOpacity(fillBase, fillOp);
      const fontSpec = `${obj?.fontItalic ? 'italic ' : ''}${
        obj?.fontBold ? '700 ' : '600 '
      }${obj?.fontSize ?? 11}px Inter, sans-serif`;
      const txtCol = obj?.textColor ?? color;

      ctx.save();
      ctx.strokeStyle = strokeCol;
      ctx.fillStyle = strokeCol;
      ctx.lineWidth = lineWidth;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      if (lineStyle === 'dashed') ctx.setLineDash([7, 5]);
      else if (lineStyle === 'dotted') ctx.setLineDash([2, 4]);
      else ctx.setLineDash([]);

      if ((type === 'trendline' || type === 'info_line') && pts.length >= 2) {
        const dx = pts[1].x - pts[0].x;
        const dy = pts[1].y - pts[0].y;
        const len = Math.hypot(dx, dy) || 1;
        const scale = Math.max(width, height) * 2.5;
        const pStart = obj?.extendLeft
          ? { x: pts[0].x - (dx / len) * scale, y: pts[0].y - (dy / len) * scale }
          : pts[0];
        const pEnd = obj?.extendRight
          ? { x: pts[1].x + (dx / len) * scale, y: pts[1].y + (dy / len) * scale }
          : pts[1];

        ctx.beginPath();
        ctx.moveTo(pStart.x, pStart.y);
        ctx.lineTo(pEnd.x, pEnd.y);
        ctx.stroke();

        if (obj?.text) {
          ctx.setLineDash([]);
          ctx.font = fontSpec;
          ctx.fillStyle = txtCol;
          const mx =
            obj.textAlign === 'left'
              ? pts[0].x + 6
              : obj.textAlign === 'right'
              ? pts[1].x - ctx.measureText(obj.text).width - 6
              : (pts[0].x + pts[1].x) / 2 - ctx.measureText(obj.text).width / 2;
          ctx.fillText(obj.text, mx, (pts[0].y + pts[1].y) / 2 - 6);
        }

        if (isSelected || type === 'info_line' || obj?.showStats) {
          ctx.setLineDash([]);
          const diff = ptsData[1].price - ptsData[0].price;
          const pct = (diff / Math.max(ptsData[0].price, 1e-9)) * 100;
          const bars = Math.round(Math.abs(ptsData[1].time - ptsData[0].time) / tfSec);
          const angle = Math.round(
            (-Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x) * 180) / Math.PI
          );
          const label =
            type === 'info_line' || obj?.showStats
              ? `${diff >= 0 ? '+' : ''}${formatPrice(diff, precision)} (${
                  pct >= 0 ? '+' : ''
                }${pct.toFixed(2)}%) • ${bars}b • ${angle}°`
              : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;

          ctx.font = '600 10px "JetBrains Mono", monospace';
          const tw = ctx.measureText(label).width + 12;
          const lx = (pts[0].x + pts[1].x) / 2 - tw / 2;
          const ly = (pts[0].y + pts[1].y) / 2 - 24;
          ctx.fillStyle = theme === 'dark' ? 'rgba(19,23,34,0.92)' : 'rgba(255,255,255,0.94)';
          ctx.strokeStyle = strokeCol;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(lx, ly, tw, 18, 4);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = color;
          ctx.fillText(label, lx + 6, ly + 12.5);
        }
      } else if (type === 'ray' && pts.length >= 2) {
        const dx = pts[1].x - pts[0].x;
        const dy = pts[1].y - pts[0].y;
        const len = Math.hypot(dx, dy) || 1;
        const scale = Math.max(width, height) * 2.5;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[0].x + (dx / len) * scale, pts[0].y + (dy / len) * scale);
        ctx.stroke();
      } else if (type === 'extended_line' && pts.length >= 2) {
        const dx = pts[1].x - pts[0].x;
        const dy = pts[1].y - pts[0].y;
        const len = Math.hypot(dx, dy) || 1;
        const scale = Math.max(width, height) * 2.5;
        ctx.beginPath();
        ctx.moveTo(pts[0].x - (dx / len) * scale, pts[0].y - (dy / len) * scale);
        ctx.lineTo(pts[0].x + (dx / len) * scale, pts[0].y + (dy / len) * scale);
        ctx.stroke();
      } else if ((type === 'hline' || type === 'hray') && pts.length >= 1) {
        const startX = type === 'hray' ? pts[0].x : 0;
        ctx.beginPath();
        ctx.moveTo(startX, pts[0].y);
        ctx.lineTo(width, pts[0].y);
        ctx.stroke();
        ctx.setLineDash([]);

        if (obj?.text) {
          ctx.font = fontSpec;
          ctx.fillStyle = txtCol;
          ctx.fillText(obj.text, Math.max(plotLeft + 12, startX + 12), pts[0].y - 6);
        }

        const priceLabel = formatPrice(ptsData[0].price, precision);
        ctx.font = '600 10px "JetBrains Mono", monospace';
        const tw = ctx.measureText(priceLabel).width + 12;
        ctx.fillStyle = color;
        const tagX = isLeftScale ? 4 : width - tw - 4;
        ctx.fillRect(tagX, pts[0].y - 9, tw, 18);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(priceLabel, tagX + 6, pts[0].y + 3.5);
      } else if (type === 'vline' && pts.length >= 1) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, 0);
        ctx.lineTo(pts[0].x, height);
        ctx.stroke();
      } else if (type === 'cross_line' && pts.length >= 1) {
        ctx.beginPath();
        ctx.moveTo(0, pts[0].y);
        ctx.lineTo(width, pts[0].y);
        ctx.moveTo(pts[0].x, 0);
        ctx.lineTo(pts[0].x, height);
        ctx.stroke();
      } else if (type === 'channel' && pts.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        ctx.stroke();
        if (pts.length >= 3) {
          const ox = pts[2].x - pts[0].x;
          const oy = pts[2].y - pts[0].y;
          const p3 = { x: pts[1].x + ox, y: pts[1].y + oy };
          ctx.beginPath();
          ctx.moveTo(pts[2].x, pts[2].y);
          ctx.lineTo(p3.x, p3.y);
          ctx.stroke();

          ctx.fillStyle = fillCol;
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          ctx.lineTo(pts[1].x, pts[1].y);
          ctx.lineTo(p3.x, p3.y);
          ctx.lineTo(pts[2].x, pts[2].y);
          ctx.closePath();
          ctx.fill();

          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo((pts[0].x + pts[2].x) / 2, (pts[0].y + pts[2].y) / 2);
          ctx.lineTo((pts[1].x + p3.x) / 2, (pts[1].y + p3.y) / 2);
          ctx.stroke();
        }
      } else if (type === 'regression_channel' && pts.length >= 2) {
        const reg = computeLinearRegression(candles, ptsData[0].time, ptsData[1].time);
        if (reg) {
          const m0 = toScreen({ time: reg.startTime, price: reg.midStart });
          const m1 = toScreen({ time: reg.endTime, price: reg.midEnd });
          const u0 = toScreen({ time: reg.startTime, price: reg.upperStart });
          const u1 = toScreen({ time: reg.endTime, price: reg.upperEnd });
          const l0 = toScreen({ time: reg.startTime, price: reg.lowerStart });
          const l1 = toScreen({ time: reg.endTime, price: reg.lowerEnd });
          if (m0 && m1 && u0 && u1 && l0 && l1) {
            ctx.fillStyle = fillCol;
            ctx.beginPath();
            ctx.moveTo(u0.x, u0.y);
            ctx.lineTo(u1.x, u1.y);
            ctx.lineTo(l1.x, l1.y);
            ctx.lineTo(l0.x, l0.y);
            ctx.closePath();
            ctx.fill();

            ctx.beginPath();
            ctx.moveTo(u0.x, u0.y);
            ctx.lineTo(u1.x, u1.y);
            ctx.moveTo(l0.x, l0.y);
            ctx.lineTo(l1.x, l1.y);
            ctx.stroke();

            ctx.setLineDash([5, 4]);
            ctx.beginPath();
            ctx.moveTo(m0.x, m0.y);
            ctx.lineTo(m1.x, m1.y);
            ctx.stroke();
          }
        }
      } else if (type === 'fib' && pts.length >= 2) {
        const minX = Math.min(pts[0].x, pts[1].x);
        const maxX = Math.max(pts[0].x, pts[1].x);
        const spanW = Math.max(maxX - minX, 95);
        const pStart = obj?.fibReverse ? ptsData[1].price : ptsData[0].price;
        const pEnd = obj?.fibReverse ? ptsData[0].price : ptsData[1].price;
        const priceSpan = pEnd - pStart;

        const levels = (obj?.fibLevels ?? DEFAULT_FIB_RETRACE_LEVELS).filter((l) => l.enabled);
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = 'rgba(120,123,134,0.6)';
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        ctx.stroke();
        ctx.setLineDash([]);

        for (let i = 0; i < levels.length; i++) {
          const lvl = levels[i];
          const lvlPrice = pEnd - priceSpan * lvl.level;
          const yCoord = priceToY(lvlPrice);
          if (yCoord === null) continue;

          if (i < levels.length - 1) {
            const nextPrice = pEnd - priceSpan * levels[i + 1].level;
            const nextY = priceToY(nextPrice);
            if (nextY !== null) {
              ctx.fillStyle = hexWithOpacity(lvl.color, 7);
              ctx.fillRect(minX, Math.min(yCoord, nextY), spanW, Math.abs(nextY - yCoord));
            }
          }

          ctx.strokeStyle = lvl.color;
          ctx.lineWidth = Math.max(1, lineWidth * 0.75);
          ctx.beginPath();
          ctx.moveTo(minX, yCoord);
          ctx.lineTo(minX + spanW, yCoord);
          ctx.stroke();

          ctx.fillStyle = lvl.color;
          ctx.font = '600 10px "JetBrains Mono", monospace';
          const levelLabel = obj?.fibShowPercents
            ? `${(lvl.level * 100).toFixed(1)}%`
            : String(lvl.level);
          const textLabel =
            obj?.fibShowPrices === false
              ? levelLabel
              : `${levelLabel} (${formatPrice(lvlPrice, precision)})`;
          ctx.fillText(textLabel, minX + 6, yCoord - 3);
        }
      } else if (type === 'fib_ext' && pts.length >= 2) {
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        if (pts.length >= 3) ctx.lineTo(pts[2].x, pts[2].y);
        ctx.stroke();
        ctx.setLineDash([]);

        if (pts.length >= 3) {
          const impulse = ptsData[1].price - ptsData[0].price;
          const startX = pts[2].x;
          const spanW = Math.max(120, Math.abs(pts[2].x - pts[0].x));
          const levels = (obj?.fibLevels ?? DEFAULT_FIB_EXT_LEVELS).filter((l) => l.enabled);
          for (const lvl of levels) {
            const extPrice = ptsData[2].price + impulse * lvl.level;
            const yCoord = priceToY(extPrice);
            if (yCoord === null) continue;
            ctx.strokeStyle = lvl.color;
            ctx.lineWidth = 1.25;
            ctx.beginPath();
            ctx.moveTo(startX, yCoord);
            ctx.lineTo(startX + spanW, yCoord);
            ctx.stroke();
            ctx.fillStyle = lvl.color;
            ctx.font = '600 10px "JetBrains Mono", monospace';
            const label =
              obj?.fibShowPrices === false
                ? String(lvl.level)
                : `${lvl.level} (${formatPrice(extPrice, precision)})`;
            ctx.fillText(label, startX + 6, yCoord - 3);
          }
        }
      } else if (type === 'fib_channel' && pts.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        ctx.stroke();
        if (pts.length >= 3) {
          const ox = pts[2].x - pts[0].x;
          const oy = pts[2].y - pts[0].y;
          const levels = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1.0, 1.618];
          for (const lv of levels) {
            ctx.strokeStyle = lv === 0.618 || lv === 0.5 ? '#00D4AA' : strokeCol;
            ctx.lineWidth = lv === 0 || lv === 1 ? lineWidth : 1;
            ctx.beginPath();
            ctx.moveTo(pts[0].x + ox * lv, pts[0].y + oy * lv);
            ctx.lineTo(pts[1].x + ox * lv, pts[1].y + oy * lv);
            ctx.stroke();
            ctx.font = '600 9px "JetBrains Mono", monospace';
            ctx.fillStyle = ctx.strokeStyle;
            ctx.fillText(String(lv), pts[1].x + ox * lv + 4, pts[1].y + oy * lv);
          }
        }
      } else if (type === 'fib_timezone' && pts.length >= 2) {
        const dt = ptsData[1].time - ptsData[0].time;
        if (Math.abs(dt) > 0) {
          for (const n of FIB_TIME_NUMS) {
            const x = timeToX(ptsData[0].time + dt * n);
            if (x === null) continue;
            ctx.strokeStyle = n === 0 || n === 1 ? strokeCol : '#00D4AA';
            ctx.lineWidth = 1.2;
            ctx.setLineDash(n <= 1 ? [] : [4, 4]);
            ctx.beginPath();
            ctx.moveTo(x, 0);
            ctx.lineTo(x, height);
            ctx.stroke();
            ctx.font = '700 10px "JetBrains Mono", monospace';
            ctx.fillStyle = ctx.strokeStyle;
            ctx.fillText(String(n), x + 4, 24);
          }
        }
      } else if (type === 'fib_fan' && pts.length >= 2) {
        ctx.setLineDash([3, 3]);
        ctx.strokeRect(
          Math.min(pts[0].x, pts[1].x),
          Math.min(pts[0].y, pts[1].y),
          Math.abs(pts[1].x - pts[0].x),
          Math.abs(pts[1].y - pts[0].y)
        );
        ctx.setLineDash([]);
        const ratios = [0.236, 0.382, 0.5, 0.618, 0.786, 1.0];
        const scale = Math.max(width, height) * 2;
        for (const r of ratios) {
          const targetY = pts[0].y + (pts[1].y - pts[0].y) * r;
          const dx = pts[1].x - pts[0].x;
          const dy = targetY - pts[0].y;
          const len = Math.hypot(dx, dy) || 1;
          ctx.strokeStyle = r === 0.618 ? '#00D4AA' : strokeCol;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          ctx.lineTo(pts[0].x + (dx / len) * scale, pts[0].y + (dy / len) * scale);
          ctx.stroke();
        }
      } else if (type === 'fib_arc' && pts.length >= 2) {
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        ctx.stroke();
        ctx.setLineDash([]);
        const baseR = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const ratios = [0.382, 0.5, 0.618, 0.786, 1.0, 1.618];
        for (const r of ratios) {
          ctx.strokeStyle = r === 0.618 ? '#00D4AA' : strokeCol;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(pts[0].x, pts[0].y, baseR * r, 0, Math.PI * 2);
          ctx.stroke();
        }
      } else if (type === 'pitchfork' && pts.length >= 2) {
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        if (pts.length >= 3) {
          ctx.moveTo(pts[1].x, pts[1].y);
          ctx.lineTo(pts[2].x, pts[2].y);
        }
        ctx.stroke();
        ctx.setLineDash([]);

        if (pts.length >= 3) {
          const mid = { x: (pts[1].x + pts[2].x) / 2, y: (pts[1].y + pts[2].y) / 2 };
          const dx = mid.x - pts[0].x;
          const dy = mid.y - pts[0].y;
          const len = Math.hypot(dx, dy) || 1;
          const scale = Math.max(width, height) * 2;
          const ux = (dx / len) * scale;
          const uy = (dy / len) * scale;

          ctx.strokeStyle = '#F23645';
          ctx.lineWidth = lineWidth;
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          ctx.lineTo(pts[0].x + ux, pts[0].y + uy);
          ctx.stroke();

          ctx.strokeStyle = strokeCol;
          ctx.beginPath();
          ctx.moveTo(pts[1].x, pts[1].y);
          ctx.lineTo(pts[1].x + ux, pts[1].y + uy);
          ctx.moveTo(pts[2].x, pts[2].y);
          ctx.lineTo(pts[2].x + ux, pts[2].y + uy);
          ctx.stroke();

          ctx.fillStyle = fillCol;
          ctx.beginPath();
          ctx.moveTo(pts[1].x, pts[1].y);
          ctx.lineTo(pts[1].x + ux, pts[1].y + uy);
          ctx.lineTo(pts[2].x + ux, pts[2].y + uy);
          ctx.lineTo(pts[2].x, pts[2].y);
          ctx.closePath();
          ctx.fill();
        }
      } else if (type === 'gann_box' && pts.length >= 2) {
        const x = Math.min(pts[0].x, pts[1].x);
        const y = Math.min(pts[0].y, pts[1].y);
        const w = Math.abs(pts[1].x - pts[0].x);
        const h = Math.abs(pts[1].y - pts[0].y);
        ctx.fillStyle = fillCol;
        ctx.fillRect(x, y, w, h);
        ctx.strokeRect(x, y, w, h);

        const divs = [0.25, 0.5, 0.75];
        ctx.lineWidth = 1;
        for (const d of divs) {
          ctx.setLineDash(d === 0.5 ? [] : [4, 4]);
          ctx.beginPath();
          ctx.moveTo(x + w * d, y);
          ctx.lineTo(x + w * d, y + h);
          ctx.moveTo(x, y + h * d);
          ctx.lineTo(x + w, y + h * d);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.strokeStyle = '#F59E0B';
        ctx.beginPath();
        ctx.moveTo(x, y + h);
        ctx.lineTo(x + w, y);
        ctx.moveTo(x, y);
        ctx.lineTo(x + w, y + h);
        ctx.moveTo(x, y + h);
        ctx.lineTo(x + w, y + h * 0.5);
        ctx.moveTo(x, y + h);
        ctx.lineTo(x + w * 0.5, y);
        ctx.stroke();
      } else if ((type === 'xabcd' || type === 'abcd') && pts.length >= 2) {
        const labels = type === 'xabcd' ? ['X', 'A', 'B', 'C', 'D'] : ['A', 'B', 'C', 'D'];
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();

        if (pts.length >= 3) {
          ctx.fillStyle = fillCol;
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          ctx.lineTo(pts[1].x, pts[1].y);
          ctx.lineTo(pts[2].x, pts[2].y);
          ctx.closePath();
          ctx.fill();
        }
        if (pts.length >= 5) {
          ctx.fillStyle = fillCol;
          ctx.beginPath();
          ctx.moveTo(pts[2].x, pts[2].y);
          ctx.lineTo(pts[3].x, pts[3].y);
          ctx.lineTo(pts[4].x, pts[4].y);
          ctx.closePath();
          ctx.fill();
        }

        ctx.setLineDash([4, 4]);
        ctx.font = '700 10px "JetBrains Mono", monospace';
        if (pts.length >= 3) {
          const xa = Math.abs(ptsData[1].price - ptsData[0].price);
          const ab = Math.abs(ptsData[2].price - ptsData[1].price);
          const ratio = xa > 0 ? ab / xa : 0;
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          ctx.lineTo(pts[2].x, pts[2].y);
          ctx.stroke();
          ctx.fillStyle = '#00D4AA';
          ctx.fillText(ratio.toFixed(3), (pts[0].x + pts[2].x) / 2, (pts[0].y + pts[2].y) / 2 - 4);
        }
        if (pts.length >= 4) {
          const ab = Math.abs(ptsData[2].price - ptsData[1].price);
          const bc = Math.abs(ptsData[3].price - ptsData[2].price);
          const ratio = ab > 0 ? bc / ab : 0;
          ctx.beginPath();
          ctx.moveTo(pts[1].x, pts[1].y);
          ctx.lineTo(pts[3].x, pts[3].y);
          ctx.stroke();
          ctx.fillStyle = '#F59E0B';
          ctx.fillText(ratio.toFixed(3), (pts[1].x + pts[3].x) / 2, (pts[1].y + pts[3].y) / 2 - 4);
        }
        if (pts.length >= 5) {
          const bc = Math.abs(ptsData[3].price - ptsData[2].price);
          const cd = Math.abs(ptsData[4].price - ptsData[3].price);
          const ratio = bc > 0 ? cd / bc : 0;
          ctx.beginPath();
          ctx.moveTo(pts[2].x, pts[2].y);
          ctx.lineTo(pts[4].x, pts[4].y);
          ctx.stroke();
          ctx.fillStyle = '#EC4899';
          ctx.fillText(ratio.toFixed(3), (pts[2].x + pts[4].x) / 2, (pts[2].y + pts[4].y) / 2 - 4);
        }
        ctx.setLineDash([]);

        ctx.font = '700 11px Inter, sans-serif';
        pts.forEach((pt, idx) => {
          ctx.fillStyle = color;
          ctx.fillText(labels[idx] ?? String(idx), pt.x - 4, pt.y - 8);
        });
      } else if ((type === 'elliott_impulse' || type === 'elliott_abc') && pts.length >= 2) {
        const labels =
          type === 'elliott_impulse' ? ['(0)', '(1)', '(2)', '(3)', '(4)', '(5)'] : ['(0)', '(A)', '(B)', '(C)'];
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
        ctx.font = '700 11px "JetBrains Mono", monospace';
        pts.forEach((pt, idx) => {
          ctx.fillStyle = color;
          ctx.fillText(labels[idx] ?? String(idx), pt.x - 9, pt.y - 8);
        });
      } else if (type === 'head_shoulders' && pts.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
        if (pts.length >= 5) {
          ctx.setLineDash([5, 4]);
          ctx.strokeStyle = '#F59E0B';
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[2].y);
          ctx.lineTo(pts[pts.length - 1].x, pts[4].y);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        const hsLabels = ['L', 'LS', 'NL', 'HEAD', 'NL', 'RS', 'R'];
        ctx.font = '700 10px Inter, sans-serif';
        pts.forEach((pt, idx) => {
          ctx.fillStyle = idx === 3 ? '#F23645' : color;
          ctx.fillText(hsLabels[idx] ?? '', pt.x - 10, pt.y - 8);
        });
      } else if (type === 'bar_pattern' && pts.length >= 2) {
        const minT = Math.min(ptsData[0].time, ptsData[1].time);
        const maxT = Math.max(ptsData[0].time, ptsData[1].time);
        const srcBars = candles.filter((c) => c.time >= minT && c.time <= maxT);
        const x1 = Math.min(pts[0].x, pts[1].x);
        const x2 = Math.max(pts[0].x, pts[1].x);
        const y1 = Math.min(pts[0].y, pts[1].y);
        const y2 = Math.max(pts[0].y, pts[1].y);

        ctx.fillStyle = 'rgba(41, 98, 255, 0.1)';
        ctx.strokeStyle = 'rgba(41, 98, 255, 0.5)';
        ctx.setLineDash([4, 3]);
        ctx.fillRect(x1, y1, Math.max(12, x2 - x1), Math.max(12, y2 - y1));
        ctx.strokeRect(x1, y1, Math.max(12, x2 - x1), Math.max(12, y2 - y1));
        ctx.setLineDash([]);

        if (pts.length >= 3 && srcBars.length > 0) {
          const baseSrcOpen = srcBars[0].open;
          const anchorPrice = ptsData[2].price;
          const anchorTime = ptsData[2].time;
          const barW = Math.max(3, ((x2 - x1) / Math.max(srcBars.length, 1)) * 0.65);

          for (let i = 0; i < srcBars.length; i++) {
            const b = srcBars[i];
            const tOffset = b.time - srcBars[0].time;
            const gx = timeToX(anchorTime + tOffset);
            if (gx === null) continue;
            const go = priceToY(anchorPrice * (b.open / baseSrcOpen));
            const gc = priceToY(anchorPrice * (b.close / baseSrcOpen));
            const gh = priceToY(anchorPrice * (b.high / baseSrcOpen));
            const gl = priceToY(anchorPrice * (b.low / baseSrcOpen));
            if (go === null || gc === null || gh === null || gl === null) continue;

            const isUp = b.close >= b.open;
            ctx.strokeStyle = isUp ? 'rgba(0, 212, 170, 0.7)' : 'rgba(242, 54, 69, 0.7)';
            ctx.fillStyle = isUp ? 'rgba(0, 212, 170, 0.4)' : 'rgba(242, 54, 69, 0.4)';
            ctx.beginPath();
            ctx.moveTo(gx, gh);
            ctx.lineTo(gx, gl);
            ctx.stroke();
            ctx.fillRect(gx - barW / 2, Math.min(go, gc), barW, Math.max(1.5, Math.abs(gc - go)));
          }
        }
      } else if (type === 'rect' && pts.length >= 2) {
        const x = Math.min(pts[0].x, pts[1].x);
        const y = Math.min(pts[0].y, pts[1].y);
        const w = Math.abs(pts[1].x - pts[0].x);
        const h = Math.abs(pts[1].y - pts[0].y);
        ctx.fillStyle = fillCol;
        ctx.fillRect(x, y, w, h);
        ctx.strokeRect(x, y, w, h);
        if (obj?.showMidline !== false) {
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(x, y + h / 2);
          ctx.lineTo(x + w, y + h / 2);
          ctx.stroke();
        }
        if (obj?.text) {
          ctx.setLineDash([]);
          ctx.font = fontSpec;
          ctx.fillStyle = txtCol;
          const tx =
            obj.textAlign === 'left'
              ? x + 8
              : obj.textAlign === 'right'
              ? x + w - ctx.measureText(obj.text).width - 8
              : x + w / 2 - ctx.measureText(obj.text).width / 2;
          ctx.fillText(obj.text, tx, y + h / 2 + 4);
        }
      } else if (type === 'rotated_rect' && pts.length >= 2) {
        if (pts.length === 2) {
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          ctx.lineTo(pts[1].x, pts[1].y);
          ctx.stroke();
        } else {
          const ox = pts[2].x - pts[0].x;
          const oy = pts[2].y - pts[0].y;
          const p3 = { x: pts[1].x + ox, y: pts[1].y + oy };
          ctx.fillStyle = fillCol;
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          ctx.lineTo(pts[1].x, pts[1].y);
          ctx.lineTo(p3.x, p3.y);
          ctx.lineTo(pts[2].x, pts[2].y);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }
      } else if (type === 'ellipse' && pts.length >= 2) {
        const cx = (pts[0].x + pts[1].x) / 2;
        const cy = (pts[0].y + pts[1].y) / 2;
        const rx = Math.max(4, Math.abs(pts[1].x - pts[0].x) / 2);
        const ry = Math.max(4, Math.abs(pts[1].y - pts[0].y) / 2);
        ctx.fillStyle = fillCol;
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else if (type === 'triangle' && pts.length >= 2) {
        ctx.fillStyle = fillCol;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        if (pts.length >= 3) {
          ctx.lineTo(pts[2].x, pts[2].y);
          ctx.closePath();
          ctx.fill();
        }
        ctx.stroke();
      } else if (type === 'arc' && pts.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        if (pts.length >= 3) {
          ctx.quadraticCurveTo(pts[1].x, pts[1].y, pts[2].x, pts[2].y);
        } else {
          ctx.lineTo(pts[1].x, pts[1].y);
        }
        ctx.stroke();
      } else if (type === 'polyline' && pts.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
      } else if ((type === 'long_pos' || type === 'short_pos') && pts.length >= 2) {
        // [ApexChart Pro] TradingView Position Outcome Simulation
        const isLong = type === 'long_pos';
        const entryPt = pts[0];
        const tpPt = pts[1];
        const entryTime = ptsData[0].time;
        const boxEndTime = Math.max(
          entryTime,
          ptsData[1]?.time ?? entryTime,
          ptsData[2]?.time ?? entryTime
        );
        const entryPrice = ptsData[0].price;
        const tpPrice = ptsData[1]?.price ?? entryPrice;
        const slPrice =
          ptsData[2]?.price ??
          (isLong
            ? entryPrice - Math.abs(tpPrice - entryPrice)
            : entryPrice + Math.abs(tpPrice - entryPrice));

        const yEntry = entryPt.y;
        const yTp = tpPt.y;
        const ySlCoord = pts[2] ? pts[2].y : priceToY(slPrice);
        const ySl =
          ySlCoord !== null && ySlCoord !== undefined
            ? Number(ySlCoord)
            : yEntry + (isLong ? 40 : -40);

        const x1 = Math.min(entryPt.x, tpPt.x);
        const x2 = Math.max(entryPt.x, tpPt.x);
        const boxW = Math.max(48, x2 - x1);
        const boxRight = x1 + boxW;

        ctx.setLineDash([]);

        // 1. Base Target (TP) & Stop (SL) zones
        ctx.fillStyle = 'rgba(8, 153, 129, 0.16)';
        ctx.fillRect(x1, Math.min(yEntry, yTp), boxW, Math.abs(yTp - yEntry));
        ctx.fillStyle = 'rgba(242, 54, 69, 0.16)';
        ctx.fillRect(x1, Math.min(yEntry, ySl), boxW, Math.abs(ySl - yEntry));

        const risk = Math.abs(entryPrice - slPrice);
        const reward = Math.abs(tpPrice - entryPrice);
        const rr = risk > 0 ? reward / risk : 0;

        // 2. TradingView Chronological Trade Outcome Simulation inside [entryTime .. boxEndTime]
        let outcome: 'tp_hit' | 'sl_hit' | 'open' = 'open';
        let exitTime = entryTime;
        let exitPrice = entryPrice;
        let hasWindowBars = false;

        if (candles.length > 0) {
          // Binary search first candle with time > entryTime
          let lo = 0;
          let hi = candles.length - 1;
          let startIdx = candles.length;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (candles[mid].time > entryTime) {
              startIdx = mid;
              hi = mid - 1;
            } else {
              lo = mid + 1;
            }
          }

          let lastBarInWindow = null as (typeof candles)[number] | null;
          for (let i = startIdx; i < candles.length; i++) {
            const bar = candles[i];
            if (bar.time > boxEndTime) break;
            hasWindowBars = true;
            lastBarInWindow = bar;

            const touchedTp = isLong ? bar.high >= tpPrice : bar.low <= tpPrice;
            const touchedSl = isLong ? bar.low <= slPrice : bar.high >= slPrice;

            if (touchedTp && touchedSl) {
              const distToSl = Math.abs(bar.open - slPrice);
              const distToTp = Math.abs(bar.open - tpPrice);
              if (distToSl <= distToTp) {
                outcome = 'sl_hit';
                exitTime = bar.time;
                exitPrice = slPrice;
              } else {
                outcome = 'tp_hit';
                exitTime = bar.time;
                exitPrice = tpPrice;
              }
              break;
            } else if (touchedSl) {
              outcome = 'sl_hit';
              exitTime = bar.time;
              exitPrice = slPrice;
              break;
            } else if (touchedTp) {
              outcome = 'tp_hit';
              exitTime = bar.time;
              exitPrice = tpPrice;
              break;
            }
          }

          if (outcome === 'open' && lastBarInWindow) {
            exitTime = lastBarInWindow.time;
            exitPrice = lastBarInWindow.close;
          }
        }

        // 3. Draw Shaded Progress Column & Diagonal Dashed Trade Arrow (TradingView Style)
        if (hasWindowBars) {
          const rawExitY = priceToY(exitPrice);
          const rawExitX = timeToX(exitTime);

          if (rawExitY !== null) {
            const yExit =
              outcome === 'tp_hit'
                ? yTp
                : outcome === 'sl_hit'
                ? ySl
                : Number(rawExitY);
            const xExit =
              rawExitX !== null ? Math.max(x1, Math.min(boxRight, rawExitX)) : boxRight;

            const signedDiff = isLong ? exitPrice - entryPrice : entryPrice - exitPrice;
            const isWinOrProfit = outcome === 'tp_hit' || (outcome === 'open' && signedDiff >= 0);
            const outcomeColor = isWinOrProfit ? '#089981' : '#F23645';

            // Clamped shaded fill from x1..xExit (exact TradingView filled column up to hit candle)
            const topBound = Math.min(yEntry, yTp, ySl);
            const bottomBound = Math.max(yEntry, yTp, ySl);
            const clampedExitY = Math.max(topBound, Math.min(bottomBound, yExit));
            const colW = Math.max(2, xExit - x1);

            ctx.fillStyle = isWinOrProfit
              ? 'rgba(8, 153, 129, 0.24)'
              : 'rgba(242, 54, 69, 0.24)';
            ctx.fillRect(
              x1,
              Math.min(yEntry, clampedExitY),
              colW,
              Math.abs(clampedExitY - yEntry)
            );

            // Diagonal dashed line + arrowhead from Entry (x1, yEntry) to Exit (xExit, yExit)
            const segLen = Math.hypot(xExit - x1, yExit - yEntry);
            ctx.save();
            ctx.strokeStyle = 'rgba(203, 213, 225, 0.72)';
            ctx.lineWidth = 1.15;
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.moveTo(x1, yEntry);
            ctx.lineTo(xExit, yExit);
            ctx.stroke();
            ctx.setLineDash([]);

            if (segLen >= 10) {
              const angle = Math.atan2(yExit - yEntry, xExit - x1);
              const headLen = 6;
              ctx.strokeStyle = 'rgba(203, 213, 225, 0.85)';
              ctx.lineWidth = 1.25;
              ctx.beginPath();
              ctx.moveTo(
                xExit - headLen * Math.cos(angle - Math.PI / 6),
                yExit - headLen * Math.sin(angle - Math.PI / 6)
              );
              ctx.lineTo(xExit, yExit);
              ctx.lineTo(
                xExit - headLen * Math.cos(angle + Math.PI / 6),
                yExit - headLen * Math.sin(angle + Math.PI / 6)
              );
              ctx.stroke();
            }

            // If position is still OPEN and reaches live candle, show live horizontal tracker & PnL pill
            const lastCandle = candles[candles.length - 1];
            const tracksLiveCandle =
              outcome === 'open' && lastCandle && exitTime === lastCandle.time;

            if (tracksLiveCandle) {
              ctx.strokeStyle = outcomeColor;
              ctx.lineWidth = 1.25;
              ctx.setLineDash([3, 3]);
              ctx.beginPath();
              ctx.moveTo(x1, yExit);
              ctx.lineTo(boxRight, yExit);
              ctx.stroke();
              ctx.setLineDash([]);

              ctx.fillStyle = outcomeColor;
              ctx.beginPath();
              ctx.arc(xExit, yExit, 3.5, 0, Math.PI * 2);
              ctx.fill();
              ctx.strokeStyle = '#FFFFFF';
              ctx.lineWidth = 1.1;
              ctx.stroke();
            }

            // Show compact result pill when selected OR when actively tracking live candle
            if (isSelected || tracksLiveCandle) {
              const pct = entryPrice > 0 ? (signedDiff / entryPrice) * 100 : 0;
              const liveR = risk > 0 ? signedDiff / risk : 0;
              const statusTag =
                outcome === 'tp_hit'
                  ? 'TP HIT'
                  : outcome === 'sl_hit'
                  ? 'SL HIT'
                  : isWinOrProfit
                  ? 'OPEN'
                  : 'OPEN';
              const pnlText = `${statusTag} ${signedDiff >= 0 ? '+' : ''}${pct.toFixed(2)}% (${liveR >= 0 ? '+' : ''}${liveR.toFixed(2)}R)`;

              ctx.font = '700 10px Inter, sans-serif';
              const badgeW = Math.ceil(ctx.measureText(pnlText).width) + 12;
              const badgeH = 17;
              const rawBadgeX = boxRight + 6;
              const badgeX = Math.max(
                plotLeft + 4,
                Math.min(plotRight - badgeW - 4, rawBadgeX)
              );
              const badgeY = Math.max(4, Math.min(height - 30 - badgeH, yExit - badgeH / 2));

              ctx.fillStyle = outcomeColor;
              ctx.beginPath();
              ctx.roundRect(badgeX, badgeY, badgeW, badgeH, 4);
              ctx.fill();

              ctx.fillStyle = '#FFFFFF';
              ctx.fillText(pnlText, badgeX + 6, badgeY + 12);
            }
            ctx.restore();
          }
        }

        // 4. Entry Divider Line
        ctx.strokeStyle = 'rgba(203, 213, 225, 0.45)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x1, yEntry);
        ctx.lineTo(boxRight, yEntry);
        ctx.stroke();

        // 5. Borders & Target/Stop Labels (shown cleanly on selection or when box is wide enough)
        if (isSelected) {
          ctx.lineWidth = 1;
          ctx.strokeStyle = 'rgba(8, 153, 129, 0.85)';
          ctx.strokeRect(x1, Math.min(yEntry, yTp), boxW, Math.abs(yTp - yEntry));
          ctx.strokeStyle = 'rgba(242, 54, 69, 0.85)';
          ctx.strokeRect(x1, Math.min(yEntry, ySl), boxW, Math.abs(ySl - yEntry));
        }

        if (isSelected || boxW >= 120) {
          const tpPct = entryPrice > 0 ? (Math.abs(tpPrice - entryPrice) / entryPrice) * 100 : 0;
          const slPct = entryPrice > 0 ? (Math.abs(entryPrice - slPrice) / entryPrice) * 100 : 0;

          ctx.font = '600 10px Inter, sans-serif';
          ctx.fillStyle = '#089981';
          ctx.fillText(
            `Target: ${formatPrice(tpPrice, precision)} (+${tpPct.toFixed(2)}%) • R:R ${rr.toFixed(2)}`,
            x1 + 6,
            Math.min(yEntry, yTp) + 14
          );
          ctx.fillStyle = '#F23645';
          ctx.fillText(
            `Stop: ${formatPrice(slPrice, precision)} (-${slPct.toFixed(2)}%)`,
            x1 + 6,
            Math.max(yEntry, ySl) - 6
          );
        }

        // 6. Selection handles aligned with hitTestDrawings pts[0..2]
        if (isSelected) {
          const handlePts = [
            { x: entryPt.x, y: yEntry, c: '#2962FF' },
            { x: tpPt.x, y: yTp, c: '#089981' },
            { x: pts[2]?.x ?? tpPt.x, y: ySl, c: '#F23645' },
          ];
          for (const hp of handlePts) {
            ctx.fillStyle = '#0C0F17';
            ctx.strokeStyle = hp.c;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(hp.x, hp.y, 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
        }
      } else if ((type === 'brush' || type === 'highlighter') && pts.length >= 2) {
        if (type === 'highlighter') {
          ctx.lineWidth = Math.max(12, lineWidth * 5);
          ctx.globalAlpha = 0.34;
        }
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
      } else if (type === 'arrow_marker' && pts.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        ctx.stroke();
        ctx.setLineDash([]);
        drawArrowHead(ctx, pts[0], pts[1], 10 + lineWidth);
      } else if (type === 'text' && pts[0]) {
        ctx.setLineDash([]);
        const label = obj?.text || 'Note';
        ctx.font = fontSpec;
        const tw = ctx.measureText(label).width + 14;
        ctx.fillStyle = theme === 'dark' ? 'rgba(19, 23, 34, 0.9)' : 'rgba(255, 255, 255, 0.94)';
        ctx.strokeStyle = strokeCol;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(pts[0].x, pts[0].y - 16, tw, 24, 5);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = txtCol;
        ctx.fillText(label, pts[0].x + 7, pts[0].y);
      } else if (type === 'callout' && pts.length >= 2) {
        ctx.setLineDash([]);
        const label = obj?.text || 'Callout';
        ctx.font = fontSpec;
        const tw = Math.max(70, ctx.measureText(label).width + 16);
        const bx = pts[1].x - tw / 2;
        const by = pts[1].y - 14;

        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        ctx.stroke();

        ctx.fillStyle = theme === 'dark' ? '#1E222D' : '#FFFFFF';
        ctx.strokeStyle = strokeCol;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.roundRect(bx, by, tw, 26, 6);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = txtCol;
        ctx.fillText(label, bx + 8, by + 16.5);
      } else if (type === 'price_label' && pts[0]) {
        ctx.setLineDash([]);
        const txt = formatPrice(ptsData[0].price, precision);
        ctx.font = '700 11px "JetBrains Mono", monospace';
        const tw = ctx.measureText(txt).width + 18;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[0].x + 8, pts[0].y - 10);
        ctx.lineTo(pts[0].x + tw, pts[0].y - 10);
        ctx.lineTo(pts[0].x + tw, pts[0].y + 10);
        ctx.lineTo(pts[0].x + 8, pts[0].y + 10);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(txt, pts[0].x + 11, pts[0].y + 4);
      } else if ((type === 'ruler' || type === 'date_price_range') && pts.length >= 2) {
        const x = Math.min(pts[0].x, pts[1].x);
        const y = Math.min(pts[0].y, pts[1].y);
        const w = Math.abs(pts[1].x - pts[0].x);
        const h = Math.abs(pts[1].y - pts[0].y);
        const isUp = ptsData[1].price >= ptsData[0].price;
        const rc = type === 'date_price_range' ? color : isUp ? '#089981' : '#F23645';

        ctx.fillStyle = hexWithOpacity(rc, obj?.fillOpacity ?? 15);
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = rc;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);

        const diff = ptsData[1].price - ptsData[0].price;
        const pct = (diff / Math.max(ptsData[0].price, 1e-9)) * 100;
        const bars = Math.round(Math.abs(ptsData[1].time - ptsData[0].time) / tfSec);
        const minT = Math.min(ptsData[0].time, ptsData[1].time);
        const maxT = Math.max(ptsData[0].time, ptsData[1].time);
        const volSum = candles
          .filter((c) => c.time >= minT && c.time <= maxT)
          .reduce((a, b) => a + b.volume, 0);

        const infoText = `${diff >= 0 ? '+' : ''}${formatPrice(diff, precision)} (${
          pct >= 0 ? '+' : ''
        }${pct.toFixed(2)}%) • ${bars}b • Vol ${formatCompactNumber(volSum)}`;

        ctx.font = '600 10px "JetBrains Mono", monospace';
        const tw = ctx.measureText(infoText).width + 14;
        const bx = Math.min(Math.max(8, (pts[0].x + pts[1].x) / 2 - tw / 2), width - tw - 8);
        const by = isUp ? Math.max(8, y - 26) : Math.min(height - 30, y + h + 6);
        ctx.fillStyle = rc;
        ctx.beginPath();
        ctx.roundRect(bx, by, tw, 20, 5);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(infoText, bx + 7, by + 13.5);
      }

      if (isSelected && type !== 'brush' && type !== 'highlighter') {
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        for (const hp of pts) {
          ctx.fillStyle = 'rgba(41, 98, 255, 0.22)';
          ctx.beginPath();
          ctx.arc(hp.x, hp.y, 9, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = '#FFFFFF';
          ctx.strokeStyle = '#2962FF';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(hp.x, hp.y, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }

      ctx.restore();
    };

    if (drawingsVisible) {
      // Draw synced vertical lines piercing across from other panes
      for (const vl of crossPaneVerticalLines) {
        const pt = vl.points[0];
        if (!pt) continue;
        const vx = timeToX(pt.time);
        if (vx === null) continue;
        ctx.save();
        ctx.strokeStyle = hexWithOpacity(vl.color, vl.opacity ?? 100);
        ctx.lineWidth = vl.lineWidth;
        if (vl.lineStyle === 'dashed') ctx.setLineDash([7, 5]);
        else if (vl.lineStyle === 'dotted') ctx.setLineDash([2, 4]);
        ctx.beginPath();
        ctx.moveTo(vx, 0);
        ctx.lineTo(vx, height);
        ctx.stroke();
        ctx.restore();
      }

      for (const d of symbolDrawings) {
        if (d.visible === false) continue;
        drawSingle(
          d.type,
          d.points,
          d.color,
          d.lineWidth,
          d.lineStyle ?? 'solid',
          d.id === selectedDrawingId,
          d
        );
      }
    }

    if (
      draftPoints.length > 0 &&
      cursorPoint &&
      activeTool !== 'cursor' &&
      activeTool !== 'eraser' &&
      activeTool !== 'brush' &&
      activeTool !== 'highlighter' &&
      activeTool !== 'text'
    ) {
      drawSingle(
        activeTool,
        [...draftPoints, cursorPoint],
        drawingColor,
        drawingLineWidth,
        drawingLineStyle,
        false
      );
    }

    if ((isBrushing || isBrushingRef.current) && brushPointsRef.current.length > 1) {
      drawSingle(
        activeTool === 'highlighter' ? 'highlighter' : 'brush',
        brushPointsRef.current,
        drawingColor,
        drawingLineWidth,
        drawingLineStyle,
        false
      );
    }

    if (rulerStart && rulerEnd) {
      drawSingle('ruler', [rulerStart, rulerEnd], '#2962FF', 1.5, 'solid', false);
    }

    if (magnetMode && cursorPoint && activeTool !== 'cursor' && activeTool !== 'eraser') {
      const sp = toScreen(cursorPoint);
      if (sp) {
        ctx.fillStyle = '#00D4AA';
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.restore();
  }, [
    chart,
    chartStyle,
    minMove,
    footprintConfig,
    orderFlowMap,
    orderFlowTickVersion,
    width,
    height,
    drawingsVisible,
    symbolDrawings,
    selectedDrawingId,
    draftPoints,
    cursorPoint,
    activeTool,
    drawingColor,
    drawingLineWidth,
    drawingLineStyle,
    isBrushing,
    rulerStart,
    rulerEnd,
    magnetMode,
    toScreen,
    priceToY,
    timeToX,
    precision,
    tfSec,
    theme,
    candles,
    vpvrData,
    structureData,
    smartOverlays,
    showRsiDivOverlay,
    rsiDivSignals,
    showBacktestOnChart,
    backtestTrades,
    chartSettings.priceScalePosition,
    targetIndicatorId,
    crossPaneVerticalLines,
  ]);

  useEffect(() => {
    render();
  }, [render]);

  useEffect(() => {
    if (!chart) return;
    const onRangeChange = () => render();
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRangeChange);
    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRangeChange);
    };
  }, [chart, render]);

  const commitDrawing = useCallback(
    (type: Exclude<DrawingToolType, 'cursor' | 'eraser' | 'ruler'>, points: DrawingPoint[]) => {
      addDrawing({
        id: generateId('drw'),
        symbol,
        targetIndicatorId,
        type,
        points,
        color: drawingColor,
        lineWidth: drawingLineWidth,
        lineStyle: drawingLineStyle,
        createdAt: Date.now(),
      });
      setDraftPoints([]);
      finishToolUsage();
    },
    [
      addDrawing,
      symbol,
      targetIndicatorId,
      drawingColor,
      drawingLineWidth,
      drawingLineStyle,
      finishToolUsage,
    ]
  );

  const safeCapturePointer = (el: HTMLCanvasElement, pointerId: number) => {
    try {
      if (!el.hasPointerCapture(pointerId)) {
        el.setPointerCapture(pointerId);
      }
    } catch {
      // ignore if unsupported
    }
  };

  const safeReleasePointer = (el: HTMLCanvasElement, pointerId: number) => {
    try {
      if (el.hasPointerCapture(pointerId)) {
        el.releasePointerCapture(pointerId);
      }
    } catch {
      // ignore
    }
  };

  // Touch-device support when activeTool === 'cursor':
  // Allows dragging handles/selected drawings & SL/TP/Alert lines directly with finger without scrolling chart
  useEffect(() => {
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement;
    if (!parent || !canvas) return;

    const onParentPointerDown = (ev: PointerEvent) => {
      if (ev.pointerType !== 'touch' || activeToolRef.current !== 'cursor') return;
      if (dragStateRef.current || dragOrderLineRef.current) return;

      const rect = canvas.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;

      // 1. Check SL/TP/Alert order lines with generous touch radius
      const lineHit = hitTestOrderLines(y, true);
      if (lineHit) {
        ev.stopPropagation();
        dragOrderLineRef.current = lineHit;
        activePointerIdRef.current = ev.pointerId;
        setHoverLineDrag(true);
        safeCapturePointer(canvas, ev.pointerId);
        return;
      }

      // 2. If a drawing is already selected, allow direct touch drag on its handles or body
      if (selectedDrawingId) {
        const hit = hitTestDrawings(x, y, false, true);
        if (hit && hit.id === selectedDrawingId) {
          const target = symbolDrawings.find((d) => d.id === hit.id);
          const dataPt = screenToData(x, y, true);
          if (target && dataPt) {
            ev.stopPropagation();
            dragStateRef.current = {
              drawingId: target.id,
              mode: hit.mode,
              pointIndex: hit.pointIndex,
              startPointer: dataPt,
              originalPoints: target.points.map((pt) => ({ ...pt })),
            };
            activePointerIdRef.current = ev.pointerId;
            setHoverInteractive(true);
            safeCapturePointer(canvas, ev.pointerId);
          }
        }
      }
    };

    parent.addEventListener('pointerdown', onParentPointerDown, { capture: true });
    return () => {
      parent.removeEventListener('pointerdown', onParentPointerDown, { capture: true });
    };
  }, [hitTestOrderLines, hitTestDrawings, selectedDrawingId, symbolDrawings, screenToData]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button === 2) return;
    if (activePointerIdRef.current !== null && activePointerIdRef.current !== e.pointerId) {
      return;
    }

    const touchFriendly = e.pointerType === 'touch';
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const snapAllowed = activeTool !== 'brush' && activeTool !== 'highlighter';
    const dataPt = screenToData(x, y, snapAllowed);
    if (!dataPt) return;

    if (activeTool === 'eraser') {
      e.stopPropagation();
      e.preventDefault();
      isErasingRef.current = true;
      activePointerIdRef.current = e.pointerId;
      safeCapturePointer(e.currentTarget, e.pointerId);
      const hit = hitTestDrawings(x, y, true, touchFriendly);
      if (hit) removeDrawing(symbol, hit.id);
      return;
    }

    if (activeTool === 'cursor') {
      const hit = hitTestDrawings(x, y, false, touchFriendly);
      if (hit) {
        e.stopPropagation();
        const target = symbolDrawings.find((d) => d.id === hit.id);
        if (target) {
          setSelectedDrawingId(target.id);
          dragStateRef.current = {
            drawingId: target.id,
            mode: hit.mode,
            pointIndex: hit.pointIndex,
            startPointer: dataPt,
            originalPoints: target.points.map((pt) => ({ ...pt })),
          };
          activePointerIdRef.current = e.pointerId;
          safeCapturePointer(e.currentTarget, e.pointerId);
          return;
        }
      }

      const lineHit = hitTestOrderLines(y, touchFriendly);
      if (lineHit) {
        e.stopPropagation();
        dragOrderLineRef.current = lineHit;
        activePointerIdRef.current = e.pointerId;
        safeCapturePointer(e.currentTarget, e.pointerId);
        return;
      }

      setSelectedDrawingId(null);
      return;
    }

    e.stopPropagation();
    e.preventDefault();

    if (activeTool === 'ruler') {
      activePointerIdRef.current = e.pointerId;
      safeCapturePointer(e.currentTarget, e.pointerId);
      if (!rulerStart || (rulerStart && rulerEnd && draftPoints.length === 0)) {
        setRulerStart(dataPt);
        setRulerEnd(dataPt);
        setDraftPoints([dataPt]);
        pointerDownInfoRef.current = {
          x,
          y,
          pointerType: e.pointerType,
          startedNewDraft: true,
        };
      } else {
        setRulerEnd(dataPt);
        setDraftPoints([]);
        pointerDownInfoRef.current = null;
      }
      return;
    }

    if (activeTool === 'brush' || activeTool === 'highlighter') {
      isBrushingRef.current = true;
      setIsBrushing(true);
      activePointerIdRef.current = e.pointerId;
      brushPointsRef.current = [dataPt];
      safeCapturePointer(e.currentTarget, e.pointerId);
      scheduleRender();
      return;
    }

    if (activeTool === 'text') {
      setTextDraft({ x, y, points: [dataPt], kind: 'text' });
      setTextValue('');
      return;
    }

    if (activeTool === 'callout') {
      if (draftPoints.length === 0) {
        activePointerIdRef.current = e.pointerId;
        safeCapturePointer(e.currentTarget, e.pointerId);
        setDraftPoints([dataPt]);
        setCursorPoint(dataPt);
        pointerDownInfoRef.current = {
          x,
          y,
          pointerType: e.pointerType,
          startedNewDraft: true,
        };
      } else {
        setTextDraft({ x, y, points: [draftPoints[0], dataPt], kind: 'callout' });
        setTextValue('');
        setDraftPoints([]);
        pointerDownInfoRef.current = null;
      }
      return;
    }

    if (activeTool === 'polyline') {
      setDraftPoints((prev) => [...prev, dataPt]);
      setCursorPoint(dataPt);
      return;
    }

    if (activeTool === 'long_pos' || activeTool === 'short_pos') {
      const topPrice = series?.coordinateToPrice(Math.max(10, y - height * 0.14));
      const botPrice = series?.coordinateToPrice(Math.min(height - 10, y + height * 0.08));
      const tpDelta = topPrice ? Math.abs(Number(topPrice) - dataPt.price) : dataPt.price * 0.02;
      const slDelta = botPrice ? Math.abs(dataPt.price - Number(botPrice)) : dataPt.price * 0.01;
      const isLong = activeTool === 'long_pos';

      const tpPrice = isLong ? dataPt.price + tpDelta : Math.max(0.00001, dataPt.price - tpDelta);
      const slPrice = isLong ? Math.max(0.00001, dataPt.price - slDelta) : dataPt.price + slDelta;

      addDrawing({
        id: generateId('drw'),
        symbol,
        targetIndicatorId,
        type: activeTool,
        points: [
          dataPt,
          { time: dataPt.time + tfSec * 14, price: tpPrice },
          { time: dataPt.time + tfSec * 14, price: slPrice },
        ],
        color: isLong ? '#089981' : '#F23645',
        lineWidth: 1.5,
        lineStyle: 'solid',
        riskPercent: chartSettings.defaultRiskPercent,
        accountSize: 100000,
        createdAt: Date.now(),
      });
      finishToolUsage();
      return;
    }

    const meta = DRAWING_TOOLS_CATALOG.find((t) => t.id === activeTool);
    const reqPts = meta?.pointsRequired ?? 2;
    const nextPts = [...draftPoints, dataPt];

    if (nextPts.length >= reqPts) {
      pointerDownInfoRef.current = null;
      commitDrawing(activeTool, nextPts);
    } else {
      activePointerIdRef.current = e.pointerId;
      safeCapturePointer(e.currentTarget, e.pointerId);
      setDraftPoints(nextPts);
      setCursorPoint(dataPt);
      pointerDownInfoRef.current = {
        x,
        y,
        pointerType: e.pointerType,
        startedNewDraft: draftPoints.length === 0,
      };
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== null && e.pointerId !== activePointerIdRef.current) {
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (isErasingRef.current && activeTool === 'eraser') {
      const hit = hitTestDrawings(x, y, true, e.pointerType === 'touch');
      if (hit) removeDrawing(symbol, hit.id);
      return;
    }

    if (dragOrderLineRef.current && series) {
      const rawPrice = series.coordinateToPrice(y);
      if (rawPrice === null) return;
      const nextPrice = Math.max(0.000001, Number(Number(rawPrice).toFixed(precision)));
      const { kind, targetId } = dragOrderLineRef.current;
      if (kind === 'alert') {
        updateAlertPrice(targetId, nextPrice);
      } else {
        const pos = positions.find((p) => p.id === targetId);
        if (pos) {
          updatePositionTPSL(
            pos.id,
            kind === 'sl' ? nextPrice : pos.stopLoss,
            kind === 'tp' ? nextPrice : pos.takeProfit
          );
        }
      }
      return;
    }

    if (dragStateRef.current) {
      const pt = screenToData(x, y, true);
      if (!pt) return;
      const drag = dragStateRef.current;
      const updatedPts = drag.originalPoints.map((op) => ({ ...op }));

      if (drag.mode === 'point') {
        updatedPts[drag.pointIndex] = pt;
      } else {
        const dt = pt.time - drag.startPointer.time;
        const dp = pt.price - drag.startPointer.price;
        for (let i = 0; i < updatedPts.length; i++) {
          updatedPts[i] = {
            time: updatedPts[i].time + dt,
            price: targetIndicatorId
              ? updatedPts[i].price + dp
              : Math.max(0.000001, updatedPts[i].price + dp),
          };
        }
      }
      updateDrawing(symbol, drag.drawingId, { points: updatedPts });
      return;
    }

    if (isBrushingRef.current) {
      const nativeEv = e.nativeEvent as PointerEvent;
      const coalesced =
        typeof nativeEv.getCoalescedEvents === 'function'
          ? nativeEv.getCoalescedEvents()
          : [nativeEv];
      const eventsToProcess = coalesced.length > 0 ? coalesced : [nativeEv];
      let added = false;

      for (const cev of eventsToProcess) {
        const cx = cev.clientX - rect.left;
        const cy = cev.clientY - rect.top;
        const cpt = screenToData(cx, cy, false);
        if (!cpt) continue;
        const last = brushPointsRef.current[brushPointsRef.current.length - 1];
        const lastScreen = last ? toScreen(last) : null;
        if (!lastScreen || Math.hypot(cx - lastScreen.x, cy - lastScreen.y) >= 2.5) {
          brushPointsRef.current.push(cpt);
          added = true;
        }
      }
      if (added) {
        scheduleRender();
      }
      return;
    }

    const pt = screenToData(x, y, true);
    if (!pt) return;
    setCursorPoint(pt);

    if (activeTool === 'ruler' && draftPoints.length === 1) {
      setRulerEnd(pt);
    }
  };

  const finishBrushStroke = () => {
    if (!isBrushingRef.current) return;
    isBrushingRef.current = false;
    setIsBrushing(false);
    if (brushPointsRef.current.length >= 2) {
      addDrawing({
        id: generateId('drw'),
        symbol,
        targetIndicatorId,
        type: activeTool === 'highlighter' ? 'highlighter' : 'brush',
        points: [...brushPointsRef.current],
        color: drawingColor,
        lineWidth: drawingLineWidth,
        lineStyle: drawingLineStyle,
        createdAt: Date.now(),
      });
    }
    brushPointsRef.current = [];
    finishToolUsage();
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== null && e.pointerId !== activePointerIdRef.current) {
      return;
    }
    activePointerIdRef.current = null;
    isErasingRef.current = false;
    safeReleasePointer(e.currentTarget, e.pointerId);

    if (dragOrderLineRef.current) {
      dragOrderLineRef.current = null;
      setHoverLineDrag(false);
      return;
    }

    if (dragStateRef.current) {
      dragStateRef.current = null;
      setHoverInteractive(false);
      return;
    }

    if (isBrushingRef.current) {
      pointerDownInfoRef.current = null;
      finishBrushStroke();
      return;
    }

    // Hybrid Drag-to-Draw support (especially natural on mobile touchscreens):
    // If user pressed & dragged >= 12px from initial point, complete 2-point / callout / ruler tools on release
    const downInfo = pointerDownInfoRef.current;
    pointerDownInfoRef.current = null;
    if (downInfo && draftPoints.length === 1) {
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const dragDist = Math.hypot(x - downInfo.x, y - downInfo.y);

      if (dragDist >= 12) {
        const pt = screenToData(x, y, true);
        if (!pt) return;

        if (activeTool === 'ruler') {
          setRulerEnd(pt);
          setDraftPoints([]);
          return;
        }

        if (activeTool === 'callout') {
          setTextDraft({ x, y, points: [draftPoints[0], pt], kind: 'callout' });
          setTextValue('');
          setDraftPoints([]);
          return;
        }

        const meta = DRAWING_TOOLS_CATALOG.find((t) => t.id === activeTool);
        const reqPts = meta?.pointsRequired ?? 2;
        if (reqPts === 2) {
          commitDrawing(activeTool as Exclude<DrawingToolType, 'cursor' | 'eraser' | 'ruler'>, [
            draftPoints[0],
            pt,
          ]);
          return;
        }
        if (reqPts >= 3 && downInfo.startedNewDraft) {
          setDraftPoints([draftPoints[0], pt]);
          setCursorPoint(pt);
          return;
        }
      }
    }
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== null && e.pointerId !== activePointerIdRef.current) {
      return;
    }
    activePointerIdRef.current = null;
    isErasingRef.current = false;
    pointerDownInfoRef.current = null;
    safeReleasePointer(e.currentTarget, e.pointerId);

    if (dragOrderLineRef.current) {
      dragOrderLineRef.current = null;
      setHoverLineDrag(false);
    }
    if (dragStateRef.current) {
      dragStateRef.current = null;
      setHoverInteractive(false);
    }
    if (isBrushingRef.current) {
      finishBrushStroke();
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (activeTool === 'polyline' && draftPoints.length >= 2) {
      e.stopPropagation();
      commitDrawing('polyline', draftPoints);
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = hitTestDrawings(x, y);
    if (!hit) return;
    const target = symbolDrawings.find((d) => d.id === hit.id);
    if (!target) return;

    e.stopPropagation();
    if (target.type === 'text' || target.type === 'callout') {
      setTextDraft({
        x,
        y,
        points: target.points,
        kind: target.type,
        editingId: target.id,
      });
      setTextValue(target.text ?? '');
    } else {
      setSelectedDrawingId(target.id);
      setEditingDrawingId(target.id);
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (draftPoints.length > 0) {
      setDraftPoints([]);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = hitTestDrawings(x, y, true);
    if (hit) setSelectedDrawingId(hit.id);
    onRequestContextMenu?.(e.clientX, e.clientY, x, y, hit?.id ?? null);
  };

  const commitTextDraft = () => {
    if (textDraft && textValue.trim()) {
      if (textDraft.editingId) {
        updateDrawing(symbol, textDraft.editingId, { text: textValue.trim() });
      } else {
        addDrawing({
          id: generateId('drw'),
          symbol,
          targetIndicatorId,
          type: textDraft.kind,
          points: textDraft.points,
          color: drawingColor,
          lineWidth: 1.5,
          text: textValue.trim(),
          createdAt: Date.now(),
        });
      }
    }
    setTextDraft(null);
    setTextValue('');
    finishToolUsage();
  };

  const activeToolMeta = DRAWING_TOOLS_CATALOG.find((t) => t.id === activeTool);
  const isCanvasInteractive =
    activeTool !== 'cursor' ||
    hoverInteractive ||
    hoverLineDrag ||
    Boolean(dragStateRef.current) ||
    Boolean(dragOrderLineRef.current);

  return (
    <>
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onDoubleClick={handleDoubleClick}
        onContextMenu={handleContextMenu}
        style={{
          width,
          height,
          touchAction: isCanvasInteractive ? 'none' : 'pan-x pan-y',
        }}
        className={`absolute inset-0 z-10 select-none ${
          isCanvasInteractive ? 'touch-none' : ''
        } ${
          activeTool === 'eraser'
            ? 'pointer-events-auto cursor-cell'
            : activeTool !== 'cursor'
            ? 'pointer-events-auto cursor-crosshair'
            : hoverLineDrag || dragOrderLineRef.current
            ? 'pointer-events-auto cursor-ns-resize'
            : isCanvasInteractive
            ? 'pointer-events-auto cursor-grab active:cursor-grabbing'
            : 'pointer-events-none'
        }`}
      />

      {!targetIndicatorId && activeTool !== 'cursor' && activeToolMeta && (
        <div className="pointer-events-auto absolute bottom-10 left-3 z-20 flex max-w-[calc(100%-24px)] flex-wrap items-center gap-1.5 rounded-lg border border-[#2A2E39] bg-[#1E222D]/95 px-2.5 py-1.5 text-[11px] text-[#D1D4DC] shadow-lg backdrop-blur">
          <span className="font-bold text-[#4C82FF]">{activeToolMeta.label}</span>
          {activeToolMeta.pointsRequired > 1 && (
            <span className="font-mono text-[10px] text-[#00D4AA]">
              ({draftPoints.length}/{activeToolMeta.pointsRequired} pts)
            </span>
          )}
          {activeTool === 'polyline' && (
            <>
              <span className="hidden sm:inline text-[10px] text-[#787B86]">
                Tap vertices • Finish
              </span>
              {draftPoints.length >= 2 && (
                <button
                  type="button"
                  onClick={() => commitDrawing('polyline', draftPoints)}
                  className="rounded bg-[#089981] px-2 py-0.5 text-[10px] font-bold text-white hover:brightness-110"
                >
                  Done ({draftPoints.length})
                </button>
              )}
            </>
          )}
          <button
            type="button"
            onClick={() => {
              if (draftPoints.length > 0) {
                setDraftPoints([]);
                setRulerStart(null);
                setRulerEnd(null);
              } else {
                setActiveTool('cursor');
              }
            }}
            className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold text-[#D1D4DC] hover:bg-white/20"
          >
            {draftPoints.length > 0 ? 'Reset' : 'Exit Tool'}
          </button>
        </div>
      )}

      {textDraft && (
        <div
          style={{
            left: Math.max(8, Math.min(textDraft.x, Math.max(12, width - 236))),
            top: Math.max(8, Math.min(textDraft.y, Math.max(12, height - 52))),
          }}
          className="absolute z-30 flex max-w-[calc(100%-16px)] items-center gap-1.5 rounded-lg border border-[#2962FF] bg-[#1E222D] p-1.5 shadow-xl"
        >
          <input
            autoFocus
            value={textValue}
            onChange={(e) => setTextValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitTextDraft();
              if (e.key === 'Escape') {
                setTextDraft(null);
                finishToolUsage();
              }
            }}
            placeholder={textDraft.kind === 'callout' ? 'Callout note...' : 'Annotation text...'}
            className="w-36 sm:w-44 bg-transparent px-1.5 py-0.5 text-xs text-white outline-none placeholder:text-[#787B86]"
          />
          <button
            onClick={commitTextDraft}
            className="rounded bg-[#2962FF] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-500"
          >
            Save
          </button>
        </div>
      )}
    </>
  );
};
