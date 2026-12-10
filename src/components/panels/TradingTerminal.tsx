import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Layers,
  Minus,
  Play,
  Plus,
  RotateCcw,
  ShieldCheck,
  Terminal,
  TrendingDown,
  TrendingUp,
  X,
  XCircle,
} from 'lucide-react';
import { getSymbolInfo } from '@/data/symbols';
import { cn, formatPrice, formatTimestamp } from '@/lib/utils';
import { runBacktest } from '@/services/backtester';
import { fetchHistoricalCandles } from '@/services/marketData';
import { BottomPanelTab, useTradingStore } from '@/store/useTradingStore';
import { BacktestResult, BacktestStrategyId } from '@/types/trading';

const STRATEGIES: { id: BacktestStrategyId; label: string }[] = [
  { id: 'rsi_divergence', label: 'RSI Divergence Pro' },
  { id: 'ema_cross', label: 'EMA Cross (9/21)' },
  { id: 'supertrend', label: 'Supertrend (10,3)' },
  { id: 'rsi_reversion', label: 'RSI Reversion' },
  { id: 'bb_breakout', label: 'BB Breakout' },
];

const EquityCurveChart: React.FC<{ values: number[]; positive: boolean }> = ({
  values,
  positive,
}) => {
  if (values.length < 2) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const w = 260;
  const h = 52;
  const coords = values.map((v, i) => {
    const x = (i / (values.length - 1)) * w;
    const y = h - 4 - ((v - min) / span) * (h - 8);
    return { x, y };
  });
  const pts = coords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaPts = `0,${h} ${pts} ${w},${h}`;
  const strokeColor = positive ? '#089981' : '#F23645';

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      className="h-14 w-full max-w-[260px] overflow-hidden rounded-lg border border-slate-200/70 bg-slate-100/70 p-1 dark:border-[#262C3D] dark:bg-[#0B0E16]"
    >
      <defs>
        <linearGradient id="btEqGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={strokeColor} stopOpacity="0.28" />
          <stop offset="100%" stopColor={strokeColor} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <polygon fill="url(#btEqGrad)" points={areaPts} />
      <polyline fill="none" stroke={strokeColor} strokeWidth="1.8" points={pts} />
    </svg>
  );
};

export const TradingTerminal: React.FC = () => {
  const open = useTradingStore((s) => s.bottomPanelOpen);
  const setOpen = useTradingStore((s) => s.setBottomPanelOpen);
  const tab = useTradingStore((s) => s.bottomPanelTab);
  const setTab = useTradingStore((s) => s.setBottomPanelTab);
  const bottomHeight = useTradingStore((s) => s.panelSizes.bottomHeight);
  const updatePanelSizes = useTradingStore((s) => s.updatePanelSizes);

  const panes = useTradingStore((s) => s.panes);
  const activePaneId = useTradingStore((s) => s.activePaneId);
  const quotes = useTradingStore((s) => s.quotes);
  const dataFeed = useTradingStore((s) => s.dataFeed);
  const rsiDivConfig = useTradingStore((s) => s.rsiDivConfig);

  const paperBalance = useTradingStore((s) => s.paperBalance);
  const positions = useTradingStore((s) => s.positions);
  const pendingOrders = useTradingStore((s) => s.pendingOrders);
  const closedTrades = useTradingStore((s) => s.closedTrades);

  const placeMarketOrder = useTradingStore((s) => s.placeMarketOrder);
  const placeLimitOrder = useTradingStore((s) => s.placeLimitOrder);
  const cancelPendingOrder = useTradingStore((s) => s.cancelPendingOrder);
  const closePosition = useTradingStore((s) => s.closePosition);
  const updatePositionTPSL = useTradingStore((s) => s.updatePositionTPSL);
  const resetPaperAccount = useTradingStore((s) => s.resetPaperAccount);
  const addToast = useTradingStore((s) => s.addToast);

  const showBacktestOnChart = useTradingStore((s) => s.showBacktestOnChart);
  const setBacktestOverlay = useTradingStore((s) => s.setBacktestOverlay);

  const activePane = panes.find((p) => p.id === activePaneId) ?? panes[0];
  const info = useMemo(() => getSymbolInfo(activePane.symbol), [activePane.symbol]);
  const markPrice = quotes[activePane.symbol]?.price ?? info.basePrice;

  const spreadHalf = Math.max(info.minMove * 2, markPrice * 0.00004);
  const bidPrice = Math.max(info.minMove, markPrice - spreadHalf);
  const askPrice = markPrice + spreadHalf;

  const [orderType, setOrderType] = useState<'market' | 'limit'>('market');
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [qtyInput, setQtyInput] = useState(() => (info.category === 'Crypto' ? '0.25' : '10'));
  const [limitInput, setLimitInput] = useState(() => markPrice.toFixed(info.precision));
  const [slInput, setSlInput] = useState('');
  const [tpInput, setTpInput] = useState('');

  // Backtester State
  const [strategyId, setStrategyId] = useState<BacktestStrategyId>('rsi_divergence');
  const [btCapital, setBtCapital] = useState('10000');
  const [btResult, setBtResult] = useState<BacktestResult | null>(null);
  const [btLoading, setBtLoading] = useState(false);

  useEffect(() => {
    setLimitInput(markPrice.toFixed(info.precision));
    setQtyInput(info.category === 'Crypto' && markPrice > 500 ? '0.25' : info.category === 'Crypto' ? '1' : '10');
    setSlInput('');
    setTpInput('');
  }, [activePane.symbol]);

  const totalUnrealizedPnl = useMemo(() => {
    return positions.reduce((sum, pos) => {
      const pInfo = getSymbolInfo(pos.symbol);
      const curr = quotes[pos.symbol]?.price ?? pInfo.basePrice;
      const diff = pos.side === 'buy' ? curr - pos.entryPrice : pos.entryPrice - curr;
      return sum + diff * pos.quantity;
    }, 0);
  }, [positions, quotes]);

  const equity = paperBalance + totalUnrealizedPnl;

  const parsedQty = Number(qtyInput);
  const parsedLimit = Number(limitInput);
  const execPrice =
    orderType === 'market'
      ? side === 'buy'
        ? askPrice
        : bidPrice
      : Number.isFinite(parsedLimit) && parsedLimit > 0
      ? parsedLimit
      : markPrice;

  const parsedSl = slInput.trim() ? Number(slInput) : undefined;
  const parsedTp = tpInput.trim() ? Number(tpInput) : undefined;

  const orderValidationError = useMemo(() => {
    if (!Number.isFinite(parsedQty) || parsedQty <= 0) return 'Enter a valid quantity > 0';
    if (orderType === 'limit' && (!Number.isFinite(parsedLimit) || parsedLimit <= 0)) {
      return 'Enter a valid limit price > 0';
    }
    if (parsedSl !== undefined) {
      if (!Number.isFinite(parsedSl) || parsedSl <= 0) return 'Invalid Stop Loss price';
      if (side === 'buy' && parsedSl >= execPrice) return 'Buy Stop Loss must be below entry';
      if (side === 'sell' && parsedSl <= execPrice) return 'Sell Stop Loss must be above entry';
    }
    if (parsedTp !== undefined) {
      if (!Number.isFinite(parsedTp) || parsedTp <= 0) return 'Invalid Take Profit price';
      if (side === 'buy' && parsedTp <= execPrice) return 'Buy Take Profit must be above entry';
      if (side === 'sell' && parsedTp >= execPrice) return 'Sell Take Profit must be below entry';
    }
    return null;
  }, [parsedQty, orderType, parsedLimit, parsedSl, parsedTp, side, execPrice]);

  const preTradeStats = useMemo(() => {
    const qty = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 0;
    const notional = qty * execPrice;
    const estRiskUsd =
      parsedSl && Number.isFinite(parsedSl) && parsedSl > 0
        ? Math.abs(execPrice - parsedSl) * qty
        : null;
    const estRewardUsd =
      parsedTp && Number.isFinite(parsedTp) && parsedTp > 0
        ? Math.abs(parsedTp - execPrice) * qty
        : null;
    const rrRatio =
      estRiskUsd && estRewardUsd && estRiskUsd > 0 ? estRewardUsd / estRiskUsd : null;
    return { notional, estRiskUsd, estRewardUsd, rrRatio };
  }, [parsedQty, execPrice, parsedSl, parsedTp]);

  const qtyStep = useMemo(() => {
    if (info.category === 'Crypto') {
      if (markPrice > 10000) return 0.05;
      if (markPrice > 500) return 0.1;
      if (markPrice > 10) return 1;
      return 10;
    }
    if (info.category === 'Forex') return 100;
    return 1;
  }, [info.category, markPrice]);

  const adjustQty = (dir: -1 | 1) => {
    const curr = Number.isFinite(parsedQty) ? parsedQty : 0;
    const next = Math.max(info.category === 'Crypto' ? 0.01 : 1, curr + dir * qtyStep);
    const decimals = qtyStep < 1 ? 2 : 0;
    setQtyInput(Number(next.toFixed(decimals)).toString());
  };

  const applySlPresetPct = (pct: number) => {
    const factor = side === 'buy' ? 1 - pct / 100 : 1 + pct / 100;
    setSlInput((execPrice * factor).toFixed(info.precision));
  };

  const applyTpPresetPct = (pct: number) => {
    const factor = side === 'buy' ? 1 + pct / 100 : 1 - pct / 100;
    setTpInput((execPrice * factor).toFixed(info.precision));
  };

  const applyEquityPctSize = (equityPct: number) => {
    if (execPrice <= 0) return;
    const usd = Math.max(0, equity) * (equityPct / 100);
    const qty = usd / execPrice;
    setQtyInput(qty >= 10 ? qty.toFixed(1) : qty.toFixed(4));
  };

  const applyRiskSizing = (riskPct: number) => {
    const entry = execPrice;
    const sl = Number(slInput);
    const riskDollars = Math.max(0, equity) * (riskPct / 100);
    if (Number.isFinite(sl) && sl > 0 && Math.abs(entry - sl) > 0) {
      const qty = riskDollars / Math.abs(entry - sl);
      setQtyInput(qty >= 10 ? qty.toFixed(1) : qty.toFixed(4));
    } else {
      const qty = riskDollars / Math.max(entry * 0.01, info.minMove);
      setQtyInput(qty >= 10 ? qty.toFixed(1) : qty.toFixed(4));
    }
  };

  const setNotionalSize = (usd: number) => {
    if (execPrice <= 0) return;
    const qty = usd / execPrice;
    setQtyInput(qty >= 10 ? qty.toFixed(1) : qty.toFixed(4));
  };

  const submitOrder = (e: React.FormEvent) => {
    e.preventDefault();
    if (orderValidationError) {
      addToast({
        title: 'Invalid Order Parameters',
        description: orderValidationError,
        variant: 'danger',
      });
      return;
    }

    if (orderType === 'market') {
      placeMarketOrder({
        symbol: activePane.symbol,
        side,
        quantity: parsedQty,
        price: execPrice,
        stopLoss: parsedSl,
        takeProfit: parsedTp,
      });
    } else {
      placeLimitOrder({
        symbol: activePane.symbol,
        side,
        quantity: parsedQty,
        limitPrice: parsedLimit,
        stopLoss: parsedSl,
        takeProfit: parsedTp,
      });
    }
  };

  const handleCloseAllPositions = () => {
    if (positions.length === 0) return;
    [...positions].forEach((pos) => {
      const pInfo = getSymbolInfo(pos.symbol);
      const curr = quotes[pos.symbol]?.price ?? pInfo.basePrice;
      closePosition(pos.id, curr, 'manual');
    });
  };

  const handleMoveToBreakEven = (posId: string, entryPrice: number, takeProfit?: number) => {
    updatePositionTPSL(posId, entryPrice, takeProfit);
    addToast({
      title: 'Stop Loss Moved to Break-Even',
      description: `SL locked at entry ${formatPrice(entryPrice, info.precision)}`,
      variant: 'info',
    });
  };

  const handleRunBacktest = async (selectedStrat = strategyId) => {
    setBtLoading(true);
    try {
      const { candles } = await fetchHistoricalCandles(
        activePane.symbol,
        activePane.timeframe,
        dataFeed
      );
      const cap = Math.max(100, Number(btCapital) || 10000);
      const res = runBacktest(candles, selectedStrat, cap, rsiDivConfig);
      setBtResult(res);
      setBacktestOverlay(res.trades, true);
    } finally {
      setBtLoading(false);
    }
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = bottomHeight;
    const onMove = (ev: MouseEvent) => {
      const delta = startY - ev.clientY;
      updatePanelSizes({ bottomHeight: Math.max(220, Math.min(520, startH + delta)) });
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <div className="relative z-30 shrink-0 border-t border-slate-200/80 bg-white/95 backdrop-blur-md dark:border-[#222836] dark:bg-[#0D111A]/95">
      {open && (
        <div
          onMouseDown={startResize}
          title="Drag to resize terminal height"
          className="group absolute inset-x-0 -top-[2px] z-40 hidden h-[6px] cursor-ns-resize items-center justify-center transition-colors hover:bg-[#2962FF]/30 md:flex"
        >
          <div className="h-[2px] w-12 rounded-full bg-transparent transition-colors group-hover:bg-[#2962FF]" />
        </div>
      )}

      {/* Compact Single-Line Status & Action Header */}
      <div className="flex h-10 items-center justify-between gap-2 overflow-hidden px-2 sm:px-3">
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-2.5">
          <button
            onClick={() => setOpen(!open)}
            className={cn(
              'flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1 text-xs font-bold transition-all duration-150 active:scale-95',
              open
                ? 'bg-[#2962FF]/12 text-[#2962FF] ring-1 ring-[#2962FF]/25'
                : 'text-slate-800 hover:bg-slate-100 hover:text-[#2962FF] dark:text-[#E2E6F0] dark:hover:bg-[#181D2A]'
            )}
          >
            <Terminal className="h-3.5 w-3.5 shrink-0 text-[#2962FF]" />
            <span className="sm:hidden">Trading</span>
            <span className="hidden sm:inline">Trading Desk</span>
            {positions.length > 0 && (
              <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#2962FF] px-1 font-mono text-[10px] font-bold text-white">
                {positions.length}
              </span>
            )}
            {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronUp className="h-3.5 w-3.5 shrink-0" />}
          </button>

          <button
            onClick={() => {
              setTab('backtest');
              setOpen(true);
            }}
            className={cn(
              'hidden sm:inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-semibold transition-all duration-150 active:scale-95',
              open && tab === 'backtest'
                ? 'bg-[#00D4AA]/15 text-[#00D4AA] ring-1 ring-[#00D4AA]/30 shadow-glowCyan'
                : 'text-[#787B86] hover:bg-slate-100 hover:text-[#00D4AA] dark:hover:bg-[#181D2A]'
            )}
          >
            <BarChart3 className="h-3 w-3" />
            <span>Backtester</span>
          </button>

          {/* Account Equity & PnL KPIs */}
          <div className="hidden lg:flex shrink-0 items-center gap-2 whitespace-nowrap font-mono text-[11px] tabular-nums">
            <span className="rounded-md bg-slate-100/80 px-2 py-0.5 text-[#787B86] dark:bg-[#161B26]">
              Bal:{' '}
              <span className="font-semibold text-slate-800 dark:text-[#D1D4DC]">
                ${paperBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
            </span>
            <span className="rounded-md bg-slate-100/80 px-2 py-0.5 text-[#787B86] dark:bg-[#161B26]">
              Eq:{' '}
              <span className="font-semibold text-slate-900 dark:text-white">
                ${equity.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
            </span>
            <span
              className={cn(
                'rounded-md px-2 py-0.5 font-semibold',
                totalUnrealizedPnl >= 0
                  ? 'bg-[#089981]/12 text-[#089981]'
                  : 'bg-[#F23645]/12 text-[#F23645]'
              )}
            >
              PnL: {totalUnrealizedPnl >= 0 ? '+' : ''}${totalUnrealizedPnl.toFixed(2)}
            </span>
          </div>
        </div>

        {/* Right: Quick Buy / Sell + Live Spread */}
        <div className="flex shrink-0 items-center gap-1.5">
          <div className="hidden xl:flex items-center gap-1 rounded-md border border-slate-200/80 bg-slate-50 px-2 py-0.5 font-mono text-[10px] text-[#787B86] dark:border-[#252B3B] dark:bg-[#141923]">
            <span>{info.displaySymbol}</span>
            <span className="text-[#F23645]">{formatPrice(bidPrice, info.precision)}</span>
            <span>/</span>
            <span className="text-[#089981]">{formatPrice(askPrice, info.precision)}</span>
          </div>

          <button
            onClick={() => {
              setSide('buy');
              setTab('positions');
              setOpen(true);
            }}
            className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg border border-[#089981]/30 bg-[#089981]/15 px-2.5 py-1 text-[11px] font-bold text-[#089981] transition hover:bg-[#089981] hover:text-white active:scale-95"
          >
            <ArrowUpRight className="h-3 w-3 shrink-0" />
            <span>Buy {info.displaySymbol}</span>
          </button>
          <button
            onClick={() => {
              setSide('sell');
              setTab('positions');
              setOpen(true);
            }}
            className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg border border-[#F23645]/30 bg-[#F23645]/15 px-2.5 py-1 text-[11px] font-bold text-[#F23645] transition hover:bg-[#F23645] hover:text-white active:scale-95"
          >
            <ArrowDownRight className="h-3 w-3 shrink-0" />
            <span>Sell {info.displaySymbol}</span>
          </button>
        </div>
      </div>

      {/* Expanded Terminal Body */}
      {open && (
        <div
          style={{ '--terminal-h': `${Math.max(260, bottomHeight)}px` } as React.CSSProperties}
          className="grid max-h-[68dvh] grid-cols-1 overflow-y-auto border-t border-slate-200 dark:border-[#222836] md:h-[var(--terminal-h)] md:max-h-none md:grid-cols-12 md:overflow-hidden"
        >
          {/* Left: Institutional Order Execution Ticket */}
          <form
            onSubmit={submitOrder}
            className="flex shrink-0 flex-col justify-between gap-2.5 border-b border-slate-200 bg-slate-50/50 p-3 dark:border-[#222836] dark:bg-[#0B0F17]/70 md:col-span-5 lg:col-span-4 md:overflow-y-auto md:border-b-0 md:border-r"
          >
            <div className="space-y-2.5">
              {/* Header + Market/Limit Switch */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="truncate text-xs font-bold text-slate-900 dark:text-white">
                    {info.displaySymbol}
                  </span>
                  <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700 dark:bg-[#1B2130] dark:text-[#9CA3AF]">
                    {formatPrice(markPrice, info.precision)}
                  </span>
                </div>
                <div className="flex shrink-0 rounded-lg bg-slate-200/70 p-0.5 text-[10px] font-bold dark:bg-[#171C28]">
                  {(['market', 'limit'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setOrderType(t)}
                      className={cn(
                        'rounded-md px-2.5 py-1 uppercase transition-all',
                        orderType === t
                          ? 'bg-[#2962FF] text-white shadow-sm'
                          : 'text-[#787B86] hover:text-slate-900 dark:hover:text-white'
                      )}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              </div>

              {/* Interactive Bid/Ask Side Cards */}
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setSide('buy')}
                  className={cn(
                    'flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left transition-all',
                    side === 'buy'
                      ? 'border-[#089981] bg-[#089981]/15 ring-1 ring-[#089981]/40'
                      : 'border-slate-200 bg-white hover:border-[#089981]/40 dark:border-[#242B3D] dark:bg-[#141923]'
                  )}
                >
                  <span className="flex w-full items-center justify-between text-[10px] font-bold uppercase tracking-wider text-[#089981]">
                    <span>Buy / Long</span>
                    <TrendingUp className="h-3 w-3" />
                  </span>
                  <span className="mt-0.5 font-mono text-xs font-bold tabular-nums text-slate-900 dark:text-white">
                    {formatPrice(askPrice, info.precision)}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setSide('sell')}
                  className={cn(
                    'flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left transition-all',
                    side === 'sell'
                      ? 'border-[#F23645] bg-[#F23645]/15 ring-1 ring-[#F23645]/40'
                      : 'border-slate-200 bg-white hover:border-[#F23645]/40 dark:border-[#242B3D] dark:bg-[#141923]'
                  )}
                >
                  <span className="flex w-full items-center justify-between text-[10px] font-bold uppercase tracking-wider text-[#F23645]">
                    <span>Sell / Short</span>
                    <TrendingDown className="h-3 w-3" />
                  </span>
                  <span className="mt-0.5 font-mono text-xs font-bold tabular-nums text-slate-900 dark:text-white">
                    {formatPrice(bidPrice, info.precision)}
                  </span>
                </button>
              </div>

              {/* Quantity Stepper & Price */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 flex items-center justify-between text-[10px] font-medium text-[#787B86]">
                    <span>Quantity</span>
                    <span className="font-mono text-[9px]">{info.category}</span>
                  </label>
                  <div className="flex items-center overflow-hidden rounded-lg border border-slate-200 bg-white focus-within:border-[#2962FF] dark:border-[#252B3B] dark:bg-[#141923]">
                    <button
                      type="button"
                      onClick={() => adjustQty(-1)}
                      className="flex h-8 w-7 shrink-0 items-center justify-center text-[#787B86] hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-[#1E2434] dark:hover:text-white"
                      aria-label="Decrease quantity"
                    >
                      <Minus className="h-3 w-3" />
                    </button>
                    <input
                      type="number"
                      step="any"
                      value={qtyInput}
                      onChange={(e) => setQtyInput(e.target.value)}
                      className="min-w-0 flex-1 bg-transparent px-1 py-1 text-center font-mono text-xs font-semibold text-slate-900 outline-none dark:text-white"
                    />
                    <button
                      type="button"
                      onClick={() => adjustQty(1)}
                      className="flex h-8 w-7 shrink-0 items-center justify-center text-[#787B86] hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-[#1E2434] dark:hover:text-white"
                      aria-label="Increase quantity"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                <div>
                  <label className="mb-1 flex items-center justify-between text-[10px] font-medium text-[#787B86]">
                    <span>{orderType === 'market' ? 'Execution Price' : 'Limit Price'}</span>
                    <span className="font-mono text-[9px] text-[#00D4AA]">
                      {orderType === 'market' ? 'MKT' : 'LMT'}
                    </span>
                  </label>
                  <input
                    type="number"
                    step="any"
                    disabled={orderType === 'market'}
                    value={orderType === 'market' ? execPrice.toFixed(info.precision) : limitInput}
                    onChange={(e) => setLimitInput(e.target.value)}
                    className="h-8 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-xs font-semibold text-slate-900 outline-none focus:border-[#2962FF] disabled:opacity-65 dark:border-[#252B3B] dark:bg-[#141923] dark:text-white"
                  />
                </div>
              </div>

              {/* Limit Offset Quick Pills */}
              {orderType === 'limit' && (
                <div className="flex items-center gap-1">
                  {[-1, -0.5, 0, 0.5, 1].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() =>
                        setLimitInput((markPrice * (1 + pct / 100)).toFixed(info.precision))
                      }
                      className="flex-1 rounded-md bg-slate-200/70 py-1 font-mono text-[10px] font-medium text-slate-700 hover:bg-[#2962FF]/15 hover:text-[#2962FF] dark:bg-[#171C28] dark:text-[#9CA3AF]"
                    >
                      {pct === 0 ? 'Mark' : `${pct > 0 ? '+' : ''}${pct}%`}
                    </button>
                  ))}
                </div>
              )}

              {/* Quick Position Sizing Strip */}
              <div className="grid grid-cols-5 gap-1">
                {[10, 25].map((pct) => (
                  <button
                    key={`eq-${pct}`}
                    type="button"
                    onClick={() => applyEquityPctSize(pct)}
                    title={`Size ${pct}% of Equity`}
                    className="rounded-md bg-slate-200/70 py-1 font-mono text-[10px] font-semibold text-slate-700 hover:bg-slate-300/70 dark:bg-[#171C28] dark:text-[#D1D4DC] dark:hover:bg-[#22293A]"
                  >
                    {pct}% Eq
                  </button>
                ))}
                {[1000, 5000].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setNotionalSize(amt)}
                    className="rounded-md bg-slate-200/70 py-1 font-mono text-[10px] font-semibold text-slate-700 hover:bg-slate-300/70 dark:bg-[#171C28] dark:text-[#D1D4DC] dark:hover:bg-[#22293A]"
                  >
                    ${amt / 1000}k
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => applyRiskSizing(1)}
                  title="Auto-size for 1% equity risk using Stop Loss"
                  className="rounded-md bg-[#00D4AA]/15 py-1 font-mono text-[10px] font-bold text-[#00D4AA] hover:bg-[#00D4AA]/25"
                >
                  1% Risk
                </button>
              </div>

              {/* Stop Loss & Take Profit + Presets */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-[10px] font-semibold text-[#F23645]">Stop Loss</span>
                    <div className="flex gap-1">
                      {[0.5, 1, 2].map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => applySlPresetPct(p)}
                          className="rounded bg-[#F23645]/10 px-1 py-[1px] font-mono text-[9px] font-bold text-[#F23645] hover:bg-[#F23645]/20"
                        >
                          {p}%
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    type="number"
                    step="any"
                    value={slInput}
                    onChange={(e) => setSlInput(e.target.value)}
                    placeholder="Optional SL"
                    className="h-8 w-full rounded-lg border border-slate-200 bg-white px-2 font-mono text-[11px] font-medium text-[#F23645] outline-none focus:border-[#F23645] dark:border-[#252B3B] dark:bg-[#141923]"
                  />
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-[10px] font-semibold text-[#089981]">Take Profit</span>
                    <div className="flex gap-1">
                      {[1, 2, 4].map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => applyTpPresetPct(p)}
                          className="rounded bg-[#089981]/10 px-1 py-[1px] font-mono text-[9px] font-bold text-[#089981] hover:bg-[#089981]/20"
                        >
                          {p}%
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    type="number"
                    step="any"
                    value={tpInput}
                    onChange={(e) => setTpInput(e.target.value)}
                    placeholder="Optional TP"
                    className="h-8 w-full rounded-lg border border-slate-200 bg-white px-2 font-mono text-[11px] font-medium text-[#089981] outline-none focus:border-[#089981] dark:border-[#252B3B] dark:bg-[#141923]"
                  />
                </div>
              </div>

              {/* Pre-Trade Risk/Reward & Notional Summary */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-white/80 px-2.5 py-1.5 font-mono text-[10px] dark:border-[#222836] dark:bg-[#131823]">
                <span className="text-[#787B86]">
                  Value:{' '}
                  <strong className="text-slate-900 dark:text-white">
                    ${preTradeStats.notional.toLocaleString('en-US', { maximumFractionDigits: 2 })}
                  </strong>
                </span>
                {preTradeStats.rrRatio !== null && (
                  <span className="font-bold text-[#00D4AA]">
                    R:R 1:{preTradeStats.rrRatio.toFixed(2)}
                  </span>
                )}
                {(preTradeStats.estRiskUsd !== null || preTradeStats.estRewardUsd !== null) && (
                  <span className="flex items-center gap-1.5">
                    {preTradeStats.estRiskUsd !== null && (
                      <span className="text-[#F23645]">-${preTradeStats.estRiskUsd.toFixed(0)}</span>
                    )}
                    {preTradeStats.estRewardUsd !== null && (
                      <span className="text-[#089981]">+${preTradeStats.estRewardUsd.toFixed(0)}</span>
                    )}
                  </span>
                )}
              </div>

              {orderValidationError && (
                <div className="flex items-center gap-1.5 rounded-md bg-[#F23645]/10 px-2 py-1 text-[11px] font-medium text-[#F23645]">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>{orderValidationError}</span>
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={Boolean(orderValidationError)}
              className={cn(
                'flex w-full items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-bold text-white shadow-md transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50',
                side === 'buy'
                  ? 'bg-gradient-to-r from-[#089981] to-[#0AA88E] hover:brightness-110'
                  : 'bg-gradient-to-r from-[#F23645] to-[#E12D3C] hover:brightness-110'
              )}
            >
              {orderType === 'market' ? (
                <span>
                  {side === 'buy' ? 'Buy' : 'Sell'} {Number.isFinite(parsedQty) ? parsedQty : 0}{' '}
                  {info.displaySymbol} @ Market
                </span>
              ) : (
                <span>
                  Place Limit {side === 'buy' ? 'Buy' : 'Sell'} @{' '}
                  {Number.isFinite(parsedLimit) ? formatPrice(parsedLimit, info.precision) : '—'}
                </span>
              )}
            </button>
          </form>

          {/* Right: Positions / Orders / History / Strategy Backtester */}
          <div className="flex min-w-0 flex-col md:col-span-7 lg:col-span-8 md:min-h-0">
            {/* Sub-Tab Bar + Quick Desk Actions */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-2.5 py-1.5 sm:px-3 dark:border-[#222836]">
              <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
                {(
                  [
                    { id: 'positions', label: `Positions (${positions.length})` },
                    { id: 'orders', label: `Orders (${pendingOrders.length})` },
                    { id: 'history', label: `History (${closedTrades.length})` },
                    { id: 'backtest', label: 'Strategy Backtester' },
                  ] as { id: BottomPanelTab; label: string }[]
                ).map((t) => (
                  <button
                    key={t.id}
                    onClick={() => setTab(t.id)}
                    className={cn(
                      'shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1 text-xs font-semibold transition',
                      tab === t.id || (tab === 'trade' && t.id === 'positions')
                        ? t.id === 'backtest'
                          ? 'bg-[#00D4AA]/15 text-[#00D4AA] ring-1 ring-[#00D4AA]/30'
                          : 'bg-[#2962FF]/15 text-[#2962FF] ring-1 ring-[#2962FF]/25'
                        : 'text-[#787B86] hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-[#171C28] dark:hover:text-[#D1D4DC]'
                    )}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {tab !== 'backtest' && (
                <div className="flex shrink-0 items-center gap-1.5">
                  {(tab === 'positions' || tab === 'trade') && positions.length > 0 && (
                    <button
                      onClick={handleCloseAllPositions}
                      className="inline-flex items-center gap-1 rounded-md bg-[#F23645]/12 px-2 py-1 text-[11px] font-bold text-[#F23645] transition hover:bg-[#F23645] hover:text-white"
                    >
                      <XCircle className="h-3 w-3" />
                      <span>Close All</span>
                    </button>
                  )}
                  <button
                    onClick={resetPaperAccount}
                    title="Reset Virtual Balance to $100,000"
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium text-[#787B86] hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-[#1E222D] dark:hover:text-[#D1D4DC]"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span className="hidden sm:inline">Reset $100k</span>
                    <span className="sm:hidden">Reset</span>
                  </button>
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto md:overflow-auto">
              {/* POSITIONS TAB */}
              {(tab === 'positions' || tab === 'trade') && (
                <>
                  {/* Mobile Card View (< sm) */}
                  <div className="space-y-2 p-2.5 sm:hidden">
                    {positions.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-slate-200 px-4 py-7 text-center text-xs text-[#787B86] dark:border-[#242A3A]">
                        No open positions. Execute a trade or drag SL/TP lines directly on chart!
                      </div>
                    ) : (
                      positions.map((pos) => {
                        const pInfo = getSymbolInfo(pos.symbol);
                        const curr = quotes[pos.symbol]?.price ?? pos.entryPrice;
                        const pnl =
                          (pos.side === 'buy' ? curr - pos.entryPrice : pos.entryPrice - curr) *
                          pos.quantity;
                        const pnlPct =
                          ((pos.side === 'buy' ? curr - pos.entryPrice : pos.entryPrice - curr) /
                            Math.max(pos.entryPrice, 1e-9)) *
                          100;
                        const isProfit = pnl >= 0;

                        return (
                          <div
                            key={pos.id}
                            className="rounded-xl border border-slate-200 bg-white p-2.5 shadow-sm dark:border-[#232939] dark:bg-[#131823]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs font-bold text-slate-900 dark:text-white">
                                  {pInfo.displaySymbol}
                                </span>
                                <span
                                  className={cn(
                                    'rounded px-1.5 py-0.5 text-[10px] font-bold uppercase',
                                    pos.side === 'buy'
                                      ? 'bg-[#089981]/15 text-[#089981]'
                                      : 'bg-[#F23645]/15 text-[#F23645]'
                                  )}
                                >
                                  {pos.side === 'buy' ? 'LONG' : 'SHORT'}
                                </span>
                                <span className="font-mono text-[11px] text-[#787B86]">
                                  ×{pos.quantity}
                                </span>
                              </div>
                              <span
                                className={cn(
                                  'font-mono text-xs font-bold tabular-nums',
                                  isProfit ? 'text-[#089981]' : 'text-[#F23645]'
                                )}
                              >
                                {isProfit ? '+' : ''}${pnl.toFixed(2)} ({isProfit ? '+' : ''}
                                {pnlPct.toFixed(2)}%)
                              </span>
                            </div>

                            <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[11px] text-[#787B86]">
                              <div>
                                Entry:{' '}
                                <span className="text-slate-800 dark:text-[#D1D4DC]">
                                  {formatPrice(pos.entryPrice, pInfo.precision)}
                                </span>
                              </div>
                              <div>
                                Mark:{' '}
                                <span className="text-slate-800 dark:text-[#D1D4DC]">
                                  {formatPrice(curr, pInfo.precision)}
                                </span>
                              </div>
                              <div>
                                SL:{' '}
                                <span className="text-[#F23645]">
                                  {pos.stopLoss ? formatPrice(pos.stopLoss, pInfo.precision) : '—'}
                                </span>
                              </div>
                              <div>
                                TP:{' '}
                                <span className="text-[#089981]">
                                  {pos.takeProfit ? formatPrice(pos.takeProfit, pInfo.precision) : '—'}
                                </span>
                              </div>
                            </div>

                            <div className="mt-2.5 flex items-center justify-end gap-1.5">
                              {isProfit && pos.stopLoss !== pos.entryPrice && (
                                <button
                                  onClick={() =>
                                    handleMoveToBreakEven(pos.id, pos.entryPrice, pos.takeProfit)
                                  }
                                  className="inline-flex items-center gap-1 rounded-md bg-[#2962FF]/15 px-2.5 py-1 text-[11px] font-semibold text-[#2962FF]"
                                >
                                  <ShieldCheck className="h-3 w-3" />
                                  BE
                                </button>
                              )}
                              <button
                                onClick={() => closePosition(pos.id, curr, 'manual')}
                                className="rounded-md bg-[#F23645]/15 px-3 py-1 text-[11px] font-bold text-[#F23645] hover:bg-[#F23645] hover:text-white"
                              >
                                Close
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>

                  {/* Desktop Table View (>= sm) */}
                  <div className="hidden sm:block overflow-x-auto">
                    <table className="w-full min-w-[580px] text-left text-xs">
                      <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase text-[#787B86] dark:bg-[#0B0E16]">
                        <tr>
                          <th className="px-3 py-1.5">Symbol</th>
                          <th className="px-3 py-1.5">Side</th>
                          <th className="px-3 py-1.5">Qty</th>
                          <th className="px-3 py-1.5">Entry</th>
                          <th className="px-3 py-1.5">Mark</th>
                          <th className="px-3 py-1.5">SL / TP</th>
                          <th className="px-3 py-1.5 text-right">Unrealized PnL</th>
                          <th className="px-3 py-1.5 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono text-[11px] tabular-nums dark:divide-[#2A2E39]/50">
                        {positions.length === 0 ? (
                          <tr>
                            <td colSpan={8} className="px-3 py-8 text-center font-sans text-[#787B86]">
                              No open positions. Drag SL/TP lines directly on chart once opened!
                            </td>
                          </tr>
                        ) : (
                          positions.map((pos) => {
                            const pInfo = getSymbolInfo(pos.symbol);
                            const curr = quotes[pos.symbol]?.price ?? pos.entryPrice;
                            const pnl =
                              (pos.side === 'buy' ? curr - pos.entryPrice : pos.entryPrice - curr) *
                              pos.quantity;
                            const pnlPct =
                              ((pos.side === 'buy' ? curr - pos.entryPrice : pos.entryPrice - curr) /
                                Math.max(pos.entryPrice, 1e-9)) *
                              100;

                            return (
                              <tr key={pos.id} className="hover:bg-slate-50 dark:hover:bg-[#171C28]">
                                <td className="px-3 py-1.5 font-sans font-bold text-slate-900 dark:text-[#D1D4DC]">
                                  {pInfo.displaySymbol}
                                </td>
                                <td className="px-3 py-1.5">
                                  <span
                                    className={cn(
                                      'rounded px-1.5 py-0.5 text-[10px] font-bold uppercase',
                                      pos.side === 'buy'
                                        ? 'bg-[#089981]/15 text-[#089981]'
                                        : 'bg-[#F23645]/15 text-[#F23645]'
                                    )}
                                  >
                                    {pos.side === 'buy' ? 'LONG' : 'SHORT'}
                                  </span>
                                </td>
                                <td className="px-3 py-1.5">{pos.quantity}</td>
                                <td className="px-3 py-1.5">
                                  {formatPrice(pos.entryPrice, pInfo.precision)}
                                </td>
                                <td className="px-3 py-1.5">{formatPrice(curr, pInfo.precision)}</td>
                                <td className="px-3 py-1.5 text-[10px] text-[#787B86]">
                                  <span className="text-[#F23645]">
                                    {pos.stopLoss ? formatPrice(pos.stopLoss, pInfo.precision) : '—'}
                                  </span>{' '}
                                  /{' '}
                                  <span className="text-[#089981]">
                                    {pos.takeProfit ? formatPrice(pos.takeProfit, pInfo.precision) : '—'}
                                  </span>
                                </td>
                                <td
                                  className={cn(
                                    'px-3 py-1.5 text-right font-bold',
                                    pnl >= 0 ? 'text-[#089981]' : 'text-[#F23645]'
                                  )}
                                >
                                  {pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} ({pnlPct >= 0 ? '+' : ''}
                                  {pnlPct.toFixed(2)}%)
                                </td>
                                <td className="px-3 py-1.5 text-right">
                                  <div className="inline-flex items-center gap-1">
                                    {pnl > 0 && pos.stopLoss !== pos.entryPrice && (
                                      <button
                                        onClick={() =>
                                          handleMoveToBreakEven(
                                            pos.id,
                                            pos.entryPrice,
                                            pos.takeProfit
                                          )
                                        }
                                        title="Move Stop Loss to Break-Even"
                                        className="rounded bg-[#2962FF]/15 px-1.5 py-0.5 font-sans text-[10px] font-semibold text-[#2962FF] hover:bg-[#2962FF] hover:text-white"
                                      >
                                        BE
                                      </button>
                                    )}
                                    <button
                                      onClick={() => closePosition(pos.id, curr, 'manual')}
                                      className="rounded bg-[#F23645]/15 px-2 py-0.5 font-sans text-[10px] font-semibold text-[#F23645] hover:bg-[#F23645] hover:text-white"
                                    >
                                      Close
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              {/* ORDERS TAB */}
              {tab === 'orders' && (
                <>
                  <div className="space-y-2 p-2.5 sm:hidden">
                    {pendingOrders.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-slate-200 px-4 py-7 text-center text-xs text-[#787B86] dark:border-[#242A3A]">
                        No pending limit orders.
                      </div>
                    ) : (
                      pendingOrders.map((ord) => {
                        const oInfo = getSymbolInfo(ord.symbol);
                        return (
                          <div
                            key={ord.id}
                            className="flex items-center justify-between rounded-xl border border-slate-200 bg-white p-2.5 dark:border-[#232939] dark:bg-[#131823]"
                          >
                            <div>
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs font-bold text-slate-900 dark:text-white">
                                  {oInfo.displaySymbol}
                                </span>
                                <span
                                  className={cn(
                                    'rounded px-1.5 py-0.5 text-[10px] font-bold uppercase',
                                    ord.side === 'buy'
                                      ? 'bg-[#089981]/15 text-[#089981]'
                                      : 'bg-[#F23645]/15 text-[#F23645]'
                                  )}
                                >
                                  LIMIT {ord.side}
                                </span>
                              </div>
                              <div className="mt-1 font-mono text-[11px] text-[#787B86]">
                                Qty {ord.quantity} @ {formatPrice(ord.limitPrice, oInfo.precision)}
                              </div>
                            </div>
                            <button
                              onClick={() => cancelPendingOrder(ord.id)}
                              className="rounded-lg bg-slate-100 p-2 text-[#787B86] hover:bg-[#F23645]/15 hover:text-[#F23645] dark:bg-[#1B2130]"
                              aria-label="Cancel order"
                            >
                              <X className="h-4 w-4" />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div className="hidden sm:block overflow-x-auto">
                    <table className="w-full min-w-[480px] text-left text-xs">
                      <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase text-[#787B86] dark:bg-[#0B0E16]">
                        <tr>
                          <th className="px-3 py-1.5">Symbol</th>
                          <th className="px-3 py-1.5">Side</th>
                          <th className="px-3 py-1.5">Qty</th>
                          <th className="px-3 py-1.5">Limit Price</th>
                          <th className="px-3 py-1.5">SL / TP</th>
                          <th className="px-3 py-1.5 text-right">Cancel</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono text-[11px] dark:divide-[#2A2E39]/50">
                        {pendingOrders.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="px-3 py-8 text-center font-sans text-[#787B86]">
                              No pending limit orders.
                            </td>
                          </tr>
                        ) : (
                          pendingOrders.map((ord) => {
                            const oInfo = getSymbolInfo(ord.symbol);
                            return (
                              <tr key={ord.id} className="hover:bg-slate-50 dark:hover:bg-[#171C28]">
                                <td className="px-3 py-1.5 font-sans font-bold">{oInfo.displaySymbol}</td>
                                <td className="px-3 py-1.5 uppercase">{ord.side}</td>
                                <td className="px-3 py-1.5">{ord.quantity}</td>
                                <td className="px-3 py-1.5">
                                  {formatPrice(ord.limitPrice, oInfo.precision)}
                                </td>
                                <td className="px-3 py-1.5 text-[#787B86]">
                                  {ord.stopLoss ?? '—'} / {ord.takeProfit ?? '—'}
                                </td>
                                <td className="px-3 py-1.5 text-right">
                                  <button
                                    onClick={() => cancelPendingOrder(ord.id)}
                                    className="rounded p-1 text-[#787B86] hover:text-rose-400"
                                  >
                                    <X className="h-3.5 w-3.5" />
                                  </button>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              {/* HISTORY TAB */}
              {tab === 'history' && (
                <>
                  <div className="space-y-2 p-2.5 sm:hidden">
                    {closedTrades.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-slate-200 px-4 py-7 text-center text-xs text-[#787B86] dark:border-[#242A3A]">
                        No closed trades yet.
                      </div>
                    ) : (
                      closedTrades.map((t) => {
                        const tInfo = getSymbolInfo(t.symbol);
                        return (
                          <div
                            key={t.id}
                            className="rounded-xl border border-slate-200 bg-white p-2.5 dark:border-[#232939] dark:bg-[#131823]"
                          >
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs font-bold text-slate-900 dark:text-white">
                                  {tInfo.displaySymbol}
                                </span>
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-[#787B86] dark:bg-[#1B2130]">
                                  {t.side} • {t.reason}
                                </span>
                              </div>
                              <span
                                className={cn(
                                  'font-mono text-xs font-bold',
                                  t.pnl >= 0 ? 'text-[#089981]' : 'text-[#F23645]'
                                )}
                              >
                                {t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(2)}
                              </span>
                            </div>
                            <div className="mt-1 flex justify-between font-mono text-[11px] text-[#787B86]">
                              <span>Entry {formatPrice(t.entryPrice, tInfo.precision)}</span>
                              <span>Exit {formatPrice(t.exitPrice, tInfo.precision)}</span>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div className="hidden sm:block overflow-x-auto">
                    <table className="w-full min-w-[520px] text-left text-xs">
                      <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase text-[#787B86] dark:bg-[#0B0E16]">
                        <tr>
                          <th className="px-3 py-1.5">Symbol</th>
                          <th className="px-3 py-1.5">Side</th>
                          <th className="px-3 py-1.5">Entry</th>
                          <th className="px-3 py-1.5">Exit</th>
                          <th className="px-3 py-1.5">Reason</th>
                          <th className="px-3 py-1.5 text-right">Realized PnL</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono text-[11px] dark:divide-[#2A2E39]/50">
                        {closedTrades.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="px-3 py-8 text-center font-sans text-[#787B86]">
                              No closed trades yet.
                            </td>
                          </tr>
                        ) : (
                          closedTrades.map((t) => {
                            const tInfo = getSymbolInfo(t.symbol);
                            return (
                              <tr key={t.id} className="hover:bg-slate-50 dark:hover:bg-[#171C28]">
                                <td className="px-3 py-1.5 font-sans font-bold">{tInfo.displaySymbol}</td>
                                <td className="px-3 py-1.5 uppercase">{t.side}</td>
                                <td className="px-3 py-1.5">
                                  {formatPrice(t.entryPrice, tInfo.precision)}
                                </td>
                                <td className="px-3 py-1.5">
                                  {formatPrice(t.exitPrice, tInfo.precision)}
                                </td>
                                <td className="px-3 py-1.5 uppercase text-[#787B86]">{t.reason}</td>
                                <td
                                  className={cn(
                                    'px-3 py-1.5 text-right font-bold',
                                    t.pnl >= 0 ? 'text-[#089981]' : 'text-[#F23645]'
                                  )}
                                >
                                  {t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(2)} ({t.pnlPercent.toFixed(2)}%)
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              {/* STRATEGY BACKTESTER TAB */}
              {tab === 'backtest' && (
                <div className="space-y-3 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap gap-1">
                      {STRATEGIES.map((s) => (
                        <button
                          key={s.id}
                          onClick={() => {
                            setStrategyId(s.id);
                            handleRunBacktest(s.id);
                          }}
                          className={cn(
                            'rounded-lg px-2.5 py-1 text-[11px] font-semibold transition',
                            strategyId === s.id
                              ? 'bg-[#00D4AA] text-slate-950 shadow-sm'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-[#171C28] dark:text-[#D1D4DC] dark:hover:bg-[#212738]'
                          )}
                        >
                          {s.label}
                        </button>
                      ))}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex items-center rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 dark:border-[#252B3B] dark:bg-[#141923]">
                        <span className="mr-1 text-[10px] text-[#787B86]">$</span>
                        <input
                          type="number"
                          value={btCapital}
                          onChange={(e) => setBtCapital(e.target.value)}
                          title="Initial Capital ($)"
                          className="w-20 bg-transparent font-mono text-xs outline-none"
                        />
                      </div>
                      <button
                        onClick={() => handleRunBacktest(strategyId)}
                        disabled={btLoading}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[#2962FF] px-3 py-1.5 text-xs font-bold text-white shadow-sm hover:bg-blue-500 disabled:opacity-50"
                      >
                        <Play className="h-3 w-3" />
                        {btLoading ? 'Running...' : `Test ${info.displaySymbol} (${activePane.timeframe})`}
                      </button>
                      {btResult && (
                        <button
                          onClick={() =>
                            setBacktestOverlay(btResult.trades, !showBacktestOnChart)
                          }
                          title="Toggle Trade Entry/Exit Markers on Chart"
                          className={cn(
                            'inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold',
                            showBacktestOnChart
                              ? 'bg-[#00D4AA]/15 text-[#00D4AA] ring-1 ring-[#00D4AA]/30'
                              : 'bg-slate-100 text-[#787B86] dark:bg-[#171C28]'
                          )}
                        >
                          {showBacktestOnChart ? (
                            <Eye className="h-3.5 w-3.5" />
                          ) : (
                            <EyeOff className="h-3.5 w-3.5" />
                          )}
                          On Chart
                        </button>
                      )}
                    </div>
                  </div>

                  {!btResult ? (
                    <div className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-[#787B86] dark:border-[#242A3A]">
                      <Layers className="h-5 w-5 text-[#00D4AA]" />
                      <p>
                        Select any strategy above (including <strong>RSI Divergence Pro</strong>)
                        and click <strong>Test</strong> to backtest on {info.displaySymbol} (
                        {activePane.timeframe}).
                      </p>
                    </div>
                  ) : (
                    <>
                      {/* KPI Cards + Equity Curve */}
                      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-slate-50/70 p-2.5 sm:flex-row sm:items-center sm:justify-between dark:border-[#222836] dark:bg-[#121722]">
                        <div className="grid w-full grid-cols-2 gap-2 font-mono text-xs sm:grid-cols-3 lg:grid-cols-5">
                          <div className="rounded-lg bg-white/80 px-2.5 py-1.5 dark:bg-[#0C1018]">
                            <div className="text-[10px] text-[#787B86]">Net Profit</div>
                            <div
                              className={cn(
                                'font-bold',
                                btResult.netProfitUsd >= 0 ? 'text-[#089981]' : 'text-[#F23645]'
                              )}
                            >
                              {btResult.netProfitUsd >= 0 ? '+' : ''}$
                              {btResult.netProfitUsd.toFixed(2)} ({btResult.netProfitPct.toFixed(1)}%)
                            </div>
                          </div>
                          <div className="rounded-lg bg-white/80 px-2.5 py-1.5 dark:bg-[#0C1018]">
                            <div className="text-[10px] text-[#787B86]">Win Rate</div>
                            <div className="font-bold text-slate-900 dark:text-white">
                              {btResult.winRatePct.toFixed(1)}%
                            </div>
                          </div>
                          <div className="rounded-lg bg-white/80 px-2.5 py-1.5 dark:bg-[#0C1018]">
                            <div className="text-[10px] text-[#787B86]">Profit Factor</div>
                            <div className="font-bold text-[#00D4AA]">
                              {btResult.profitFactor.toFixed(2)}
                            </div>
                          </div>
                          <div className="rounded-lg bg-white/80 px-2.5 py-1.5 dark:bg-[#0C1018]">
                            <div className="text-[10px] text-[#787B86]">Max Drawdown</div>
                            <div className="font-bold text-[#F23645]">
                              -{btResult.maxDrawdownPct.toFixed(2)}%
                            </div>
                          </div>
                          <div className="rounded-lg bg-white/80 px-2.5 py-1.5 dark:bg-[#0C1018]">
                            <div className="text-[10px] text-[#787B86]">Total Trades</div>
                            <div className="font-bold text-slate-900 dark:text-white">
                              {btResult.totalTrades}
                            </div>
                          </div>
                        </div>

                        <EquityCurveChart
                          values={btResult.equityCurve}
                          positive={btResult.netProfitUsd >= 0}
                        />
                      </div>

                      {btResult.trades.length > 0 && (
                        <div className="max-h-36 overflow-auto rounded-lg border border-slate-200 dark:border-[#222836]">
                          <table className="w-full min-w-[520px] text-left font-mono text-[11px]">
                            <thead className="sticky top-0 bg-slate-50 text-[10px] text-[#787B86] dark:bg-[#0B0E16]">
                              <tr>
                                <th className="px-2.5 py-1">Side</th>
                                <th className="px-2.5 py-1">Entry Time</th>
                                <th className="px-2.5 py-1">Entry</th>
                                <th className="px-2.5 py-1">Exit</th>
                                <th className="px-2.5 py-1">Reason</th>
                                <th className="px-2.5 py-1 text-right">PnL</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-[#2A2E39]/40">
                              {[...btResult.trades].reverse().map((tr) => (
                                <tr key={tr.id}>
                                  <td
                                    className={cn(
                                      'px-2.5 py-1 font-bold uppercase',
                                      tr.side === 'buy' ? 'text-[#089981]' : 'text-[#F23645]'
                                    )}
                                  >
                                    {tr.side}
                                  </td>
                                  <td className="px-2.5 py-1 text-[#787B86]">
                                    {formatTimestamp(tr.entryTime, false)}
                                  </td>
                                  <td className="px-2.5 py-1">
                                    {formatPrice(tr.entryPrice, info.precision)}
                                  </td>
                                  <td className="px-2.5 py-1">
                                    {formatPrice(tr.exitPrice, info.precision)}
                                  </td>
                                  <td className="px-2.5 py-1 text-[#787B86]">{tr.reason}</td>
                                  <td
                                    className={cn(
                                      'px-2.5 py-1 text-right font-bold',
                                      tr.pnlUsd >= 0 ? 'text-[#089981]' : 'text-[#F23645]'
                                    )}
                                  >
                                    {tr.pnlUsd >= 0 ? '+' : ''}${tr.pnlUsd.toFixed(2)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
