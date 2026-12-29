import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Maximize, Minus, Plus, RotateCcw } from 'lucide-react';
import { NODE_HEIGHT as H, NODE_WIDTH as W, ranks } from '../ui/graph/ranks';
import { topAlignedViewport } from '../ui/graph/viewport';
import { shorten } from '../ui/graph/labels';
import { Card } from './Card';
import type { Graph, Step } from './model';

function layout(graph: Graph) {
  // Synthetic IDs keep even a step named "__proto__" out of Dagre internals.
  const ids = new Map(graph.nodes.map((n, i) => [n.id, 'step' + i]));
  const g = ranks(
    Array.from(ids.values(), (id) => ({ id })),
    graph.edges.map((e) => ({
      source: ids.get(e.from)!,
      target: ids.get(e.to)!,
      repeat: e.label === 'repeat',
    })),
  );
  const point = (id: string): { x: number; y: number } => g.node(ids.get(id)!);
  const bounds = { x: 0, y: 0, width: Number(g.graph().width), height: Number(g.graph().height) };
  return { bounds, point };
}
type Props = {
  graph: Graph;
  issues: Set<string | undefined>;
  selected?: Step;
  select: (n?: Step) => void;
};
export function Canvas({ graph, issues, selected, select }: Props) {
  const { point, bounds } = useMemo(() => layout(graph), [graph]);
  const pane = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [scale, setScale] = useState(1);
  const [mode, setMode] = useState<'fit' | 'start' | 'manual'>('start');
  const anchorX = point(graph.nodes[0]!.id).x;
  useLayoutEffect(() => {
    const el = pane.current!;
    const update = () => {
      if (mode === 'manual') return;
      const size = { width: el.clientWidth, height: el.clientHeight };
      const view = topAlignedViewport(bounds, size, { anchorX, padding: 16 });
      const zoom =
        mode === 'fit'
          ? Math.min(1, (size.width - 32) / bounds.width, (size.height - 32) / bounds.height)
          : view.zoom;
      setScale(Math.max(0.001, zoom));
      el.scrollTop = 0;
      el.scrollLeft = mode === 'fit' ? 0 : 16 - view.x;
    };
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [anchorX, bounds, mode, scale]);
  function zoom(by: number) {
    const el = pane.current!;
    const next = Math.min(2, Math.max(0.001, scale * by));
    const ratio = next / scale;
    const left = (el.scrollLeft + el.clientWidth / 2) * ratio - el.clientWidth / 2;
    const top = (el.scrollTop + el.clientHeight / 2) * ratio - el.clientHeight / 2;
    setMode('manual');
    setScale(next);
    requestAnimationFrame(() => el.scrollTo(left, top));
  }
  return (
    <>
      <div
        className="pane"
        ref={pane}
        role="group"
        aria-label="Runbook graph"
        style={{ height: Math.min(468, bounds.height + 40) }}
        onPointerDown={(e) => {
          if (
            e.pointerType !== 'mouse' ||
            e.button !== 0 ||
            (e.target as Element).closest('button')
          )
            return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = {
            x: e.clientX + e.currentTarget.scrollLeft,
            y: e.clientY + e.currentTarget.scrollTop,
          };
        }}
        onPointerMove={(e) => {
          if (drag.current)
            e.currentTarget.scrollTo(drag.current.x - e.clientX, drag.current.y - e.clientY);
        }}
        onLostPointerCapture={() => (drag.current = null)}
      >
        <div
          className="paper"
          style={{ width: bounds.width * scale + 32, height: bounds.height * scale + 32 }}
        >
          <div className="world" style={{ transform: 'scale(' + scale + ')' }}>
            <svg aria-hidden="true" width={bounds.width} height={bounds.height}>
              <defs>
                <marker id="arrow" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto">
                  <path d="M0 0L6 3L0 6Z" />
                </marker>
              </defs>
              {graph.edges.map(({ from, to, label }, i) => {
                const a = point(from),
                  b = point(to);
                const y = a.y + H / 2,
                  end = b.y - H / 2,
                  mid = (y + end) / 2;
                const back = b.y <= a.y;
                const right = Math.max(a.x, b.x) + W / 2;
                const d = back
                  ? `M${a.x + W / 2} ${a.y} C${right + 18} ${a.y} ${right + 18} ${b.y} ${b.x + W / 2} ${b.y}`
                  : `M${a.x} ${y} C${a.x} ${mid} ${b.x} ${mid} ${b.x} ${end}`;
                return (
                  <g key={i}>
                    <path
                      className="edge"
                      d={d}
                      markerEnd="url(#arrow)"
                      strokeDasharray={
                        back || label === 'finally' || label === 'on failure' ? '5 4' : undefined
                      }
                    />
                    {label && (
                      <text x={back ? right : (a.x + b.x) / 2} y={mid + 4}>
                        {shorten(label, 20)}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
            {graph.nodes.map((n, i) => {
              const { x, y } = point(n.id);
              return (
                <button
                  key={n.id}
                  className="card"
                  data-kind={n.kind}
                  data-human={n.executor === 'human'}
                  aria-pressed={selected === n}
                  style={{ left: x - W / 2, top: y - H / 2, width: W, height: H }}
                  onKeyDown={(e) => {
                    if (e.key === '+' || e.key === '=') zoom(1.25);
                    if (e.key === '-') zoom(0.8);
                    if (e.key === 'Escape') select(undefined);
                    if (e.key === '0') setMode('fit');
                    const cards = pane.current?.querySelectorAll<HTMLButtonElement>('.card');
                    const index =
                      e.key === 'Home'
                        ? 0
                        : e.key === 'End'
                          ? graph.nodes.length - 1
                          : e.key === 'ArrowDown' || e.key === 'ArrowRight'
                            ? i + 1
                            : e.key === 'ArrowUp' || e.key === 'ArrowLeft'
                              ? i - 1
                              : undefined;
                    if (index !== undefined && cards?.[index]) {
                      e.preventDefault();
                      cards[index].focus({ preventScroll: true });
                      cards[index].scrollIntoView({ block: 'nearest', inline: 'nearest' });
                    }
                  }}
                  onClick={() => select(selected === n ? undefined : n)}
                >
                  <Card node={n} issue={issues.has(n.id)} />
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <div className="controls">
        <button aria-label="Zoom out" onClick={() => zoom(0.8)}>
          <Minus />
        </button>
        <output>{Math.round(scale * 100)}%</output>
        <button aria-label="Zoom in" onClick={() => zoom(1.25)}>
          <Plus />
        </button>
        <button aria-label="Fit graph" onClick={() => setMode('fit')}>
          <Maximize />
          Fit
        </button>
        <button
          aria-label="Reset view"
          onClick={() => {
            setMode('start');
            const el = pane.current;
            if (el) {
              const view = topAlignedViewport(
                bounds,
                { width: el.clientWidth, height: el.clientHeight },
                { anchorX, padding: 16 },
              );
              el.scrollTo(16 - view.x, 0);
            }
          }}
        >
          <RotateCcw />
        </button>
      </div>
    </>
  );
}
