import React from 'react';
import { cn } from '@/lib/utils';
import { useTradingStore } from '@/store/useTradingStore';
import { ChartPane } from './ChartPane';
import { ReplayControls } from './ReplayControls';

export const ChartGrid: React.FC = () => {
  const layout = useTradingStore((s) => s.layout);
  const panes = useTradingStore((s) => s.panes);
  const activePaneId = useTradingStore((s) => s.activePaneId);
  const maximizedPaneId = useTradingStore((s) => s.maximizedPaneId);

  const visibleCount =
    layout === '1x1' ? 1 : layout === '1x2' || layout === '2x1' ? 2 : layout === '1+2' ? 3 : 4;

  const basePanes = panes.slice(0, visibleCount);
  const maxPane = maximizedPaneId ? basePanes.find((p) => p.id === maximizedPaneId) : null;
  const visiblePanes = maxPane ? [maxPane] : basePanes;
  const isMultiPane = visibleCount > 1 && !maxPane;

  const gridClass = maxPane
    ? 'grid-cols-1 grid-rows-1 h-full'
    : layout === '1x1'
    ? 'grid-cols-1 grid-rows-1 h-full'
    : layout === '1x2'
    ? 'grid-cols-1 auto-rows-[minmax(260px,1fr)] sm:h-full sm:grid-cols-2 sm:grid-rows-1'
    : layout === '2x1'
    ? 'grid-cols-1 auto-rows-[minmax(260px,1fr)] sm:h-full sm:grid-cols-1 sm:grid-rows-2'
    : 'grid-cols-1 auto-rows-[minmax(260px,1fr)] sm:h-full sm:grid-cols-2 sm:grid-rows-2';

  return (
    <div
      className={cn(
        'relative flex-1 min-w-0 min-h-0 bg-slate-200 dark:bg-[#0C0F17]',
        isMultiPane ? 'overflow-y-auto overflow-x-hidden sm:overflow-hidden' : 'overflow-hidden'
      )}
    >
      <div className={cn('grid w-full gap-[3px]', gridClass)}>
        {visiblePanes.map((pane, idx) => (
          <div
            key={pane.id}
            className={cn(
              'min-h-[260px] sm:min-h-0 min-w-0 h-full w-full',
              !maxPane && layout === '1+2' && idx === 0 && 'sm:row-span-2'
            )}
          >
            <ChartPane
              pane={pane}
              isActive={pane.id === activePaneId}
              isMultiPane={isMultiPane}
            />
          </div>
        ))}
      </div>

      <ReplayControls />
    </div>
  );
};
