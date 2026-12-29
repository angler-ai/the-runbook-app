import { useState } from 'react';
import { ArrowUpRight, CheckCircle2, List, Network, TriangleAlert, X } from 'lucide-react';
import { Card } from './Card';
import { safeLink } from './host';
import { Canvas } from './Canvas';
import type { Graph, Step } from './model';

function Details({ graph, node }: { graph: Graph; node: Step }) {
  return (
    <>
      <span className="id">
        Step ID <code>{node.id}</code>
      </span>
      {node.condition && (
        <div>
          Condition <code>{node.condition}</code>
        </div>
      )}
      {node.needs.length > 0 && <div>Needs {node.needs.join(', ')}</div>}
      {graph.edges
        .filter((e) => e.to === node.id && e.label)
        .map((e, i) => (
          <div key={i}>
            From {e.from} · {e.label}
          </div>
        ))}
      {graph.problems
        .filter((p) => p.step_id === node.id)
        .map((p, i) => (
          <div className="issue" key={i}>
            {p.message}
          </div>
        ))}
    </>
  );
}

export function Viewer({ graph, open }: { graph: Graph; open?: (url: string) => void }) {
  const { nodes, problems, href, version } = graph;
  const canDraw = nodes.length > 0 && nodes.length <= 500 && graph.edges.length <= 1500;
  const [list, setList] = useState(!canDraw);
  const [selected, select] = useState<Step>();
  const [showIssues, setShowIssues] = useState(false);
  const count = problems.length;
  const issues = new Set(problems.map((p) => p.step_id));
  const link = open && href && safeLink(href) && href.endsWith('/runbooks/' + graph.runbook_id);
  return (
    <>
      <header>
        <div>
          <h1>{graph.title || 'Runbook'}</h1>
          <div className="summary">
            {version != null && <>v{version} · </>}
            {nodes.length} {nodes.length === 1 ? 'step' : 'steps'}
            {count > 0 ? (
              <button
                className="issue"
                aria-expanded={showIssues}
                onClick={() => setShowIssues(!showIssues)}
              >
                <TriangleAlert />
                {count} {count === 1 ? 'problem' : 'problems'}
              </button>
            ) : graph.valid ? (
              <span className="valid">
                <CheckCircle2 />
                Valid
              </span>
            ) : (
              <span className="issue">Invalid draft</span>
            )}
          </div>
        </div>
        {canDraw && (
          <button
            className="toggle"
            onClick={() => {
              select(undefined);
              setList(!list);
            }}
          >
            {list ? (
              <>
                <Network />
                Graph
              </>
            ) : (
              <>
                <List />
                Step list
              </>
            )}
          </button>
        )}
      </header>
      {showIssues && (
        <ul
          className="issues"
          aria-label="Runbook problems"
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- allow keyboard scrolling
          tabIndex={0}
        >
          {problems.map((p, i) => (
            <li key={i}>
              {p.step_id && <code>{p.step_id} · </code>}
              {p.message}
            </li>
          ))}
        </ul>
      )}
      {!nodes.length ? (
        <div role="status">No graph to display. This runbook has no steps.</div>
      ) : list ? (
        <ol
          aria-label="Runbook steps"
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- allow keyboard scrolling
          tabIndex={0}
        >
          {nodes.map((n) => (
            <li key={n.id}>
              <Card node={n} issue={issues.has(n.id)} />
              <Details graph={graph} node={n} />
            </li>
          ))}
        </ol>
      ) : (
        <Canvas graph={graph} issues={issues} selected={selected} select={select} />
      )}
      {selected && (
        <section aria-label="Step details" aria-live="polite">
          <button aria-label="Close details" onClick={() => select(undefined)}>
            <X />
          </button>
          <b>
            {selected.title} · {selected.executor}
          </b>
          <br />
          <Details graph={graph} node={selected} />
        </section>
      )}
      {link && (
        <footer>
          <button onClick={() => open(href)}>
            Open in The Runbook <ArrowUpRight />
          </button>
        </footer>
      )}
    </>
  );
}
