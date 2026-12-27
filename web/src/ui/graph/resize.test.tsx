import { render, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Viewport, ReactFlowProps } from '@xyflow/react';
import { RunbookGraph, rememberGraphView, forgetGraphView } from './RunbookGraph';
import type { GraphBuilder } from './context';
import type { Outline } from '../types';
import outline from '../outline/fixtures/post-deploy.outline.json';

const flow = vi.hoisted(() => ({
  width: 1200,
  setViewport: vi.fn(),
  move: undefined as ReactFlowProps['onMove'],
}));
vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useStore: (select: (state: { width: number; height: number }) => number) =>
    select({ width: flow.width, height: 700 }),
  useReactFlow: () => ({ setViewport: flow.setViewport }),
  ReactFlow: ({ onMove }: ReactFlowProps) => {
    flow.move = onMove;
    return null;
  },
}));
const graph = () => <RunbookGraph outline={outline as Outline} viewKey="resize-test" />;
afterEach(() => {
  cleanup();
  flow.width = 1200;
  flow.setViewport.mockClear();
  forgetGraphView('resize-test');
});

it('refits when the editor narrows the canvas, without refitting on every render', () => {
  const { rerender } = render(graph());
  const initial = flow.setViewport.mock.calls[0]![0] as Viewport;
  flow.move!(null, initial);
  rerender(graph());
  expect(flow.setViewport).toHaveBeenCalledTimes(1);
  flow.width = 720;
  rerender(graph());
  expect(flow.setViewport).toHaveBeenCalledTimes(2);
  expect(flow.setViewport.mock.lastCall![0].x).toBeLessThan(initial.x);
});

it.each([{ x: 80 }, { zoom: 0.5 }])('leaves a moved view alone after %o', (change) => {
  const { rerender } = render(graph());
  const initial = flow.setViewport.mock.calls[0]![0] as Viewport;
  flow.move!(null, { ...initial, ...change });
  flow.width = 720;
  rerender(graph());
  expect(flow.setViewport).toHaveBeenCalledTimes(1);
});

it('refits when extra editor lanes shift the first step', () => {
  flow.width = 390;
  const { rerender } = render(graph());
  const initial = flow.setViewport.mock.calls[0]![0] as Viewport;
  flow.move!(null, initial);
  rerender(
    <RunbookGraph
      outline={outline as Outline}
      viewKey="resize-test"
      builder={{} as GraphBuilder}
    />,
  );
  expect(flow.setViewport.mock.lastCall![0].x).toBeLessThan(initial.x);
});

it('never fits over a remembered view', () => {
  rememberGraphView('resize-test', { viewport: { x: 20, y: 30, zoom: 0.7 } });
  const { rerender } = render(graph());
  flow.width = 720;
  rerender(graph());
  expect(flow.setViewport).not.toHaveBeenCalled();
});
