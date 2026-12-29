import dagre from '@dagrejs/dagre';

export const NODE_WIDTH = 256;
export const NODE_HEIGHT = 100;
export const SLOT_WIDTH = 168;
export const SLOT_HEIGHT = 32;

// Shared by the editor and the standalone MCP view. Repeat edges go
// back up the graph and would distort the ranks.
export function ranks(
  nodes: { id: string }[],
  edges: { source: string; target: string; repeat?: boolean }[],
  slots: { id: string }[] = [],
  builder = false,
) {
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({
    rankdir: 'TB',
    nodesep: 48,
    // The builder's "+" sits on the edge just above each step: more room.
    ranksep: builder ? 84 : 64,
  });

  for (const node of nodes) {
    g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  for (const node of slots) {
    g.setNode(node.id, { width: SLOT_WIDTH, height: SLOT_HEIGHT });
  }
  for (const edge of edges) {
    if (!edge.repeat) g.setEdge(edge.source, edge.target);
  }

  dagre.layout(g);

  return g;
}
