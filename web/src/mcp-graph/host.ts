// MCP Apps 2026-01-26. The sandbox proxy can have an opaque origin.
// Never trust the origin, HTML, CSS or tool arguments in a message.
const version = '2026-01-26';
function send(message: object) {
  window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
}
function context(data: Record<string, unknown>) {
  const root = document.documentElement;
  if (data.theme === 'light' || data.theme === 'dark') root.dataset.theme = data.theme;
  const dims = data.containerDimensions;
  if (dims && typeof dims === 'object') {
    const height = 'height' in dims ? dims.height : undefined;
    const max = 'maxHeight' in dims ? dims.maxHeight : undefined;
    document.body.style.height = typeof height === 'number' ? '100vh' : '';
    document.body.style.maxHeight = typeof max === 'number' ? max + 'px' : '';
  }
}

export function safeLink(href: string) {
  const origin = document.documentElement.dataset.origin;
  return (
    !!origin?.startsWith('https://') &&
    href.startsWith(origin + '/') &&
    /^\/p\/[a-zA-Z0-9_-]+\/runbooks\/rb_[a-zA-Z0-9_-]+$/.test(href.slice(origin.length))
  );
}

export function connect(
  show: (status: string, graph?: unknown, open?: (href: string) => void) => void,
  unmount: () => void,
) {
  let ready = false;
  let links = false;
  let nextId = 2;
  const resize = new ResizeObserver(([entry]) => {
    if (entry && ready)
      send({
        method: 'ui/notifications/size-changed',
        params: {
          width: Math.ceil(entry.contentRect.width),
          height: Math.ceil(entry.contentRect.height),
        },
      });
  });
  function open(href: string) {
    if (!ready || !links || !safeLink(href)) return;
    send({ method: 'ui/open-link', params: { url: href }, id: nextId++ });
  }
  function receive(event: MessageEvent) {
    const m = event.data;
    if (event.source !== window.parent || m?.jsonrpc !== '2.0') return;
    if (!ready) {
      if (m.id !== 1 || m.method !== undefined) return;
      if (m.result?.protocolVersion !== version) {
        show('This host could not initialize the graph.');
        return;
      }
      ready = true;
      links = !!m.result.hostCapabilities?.openLinks;
      context(m.result.hostContext ?? {});
      send({ method: 'ui/notifications/initialized', params: {} });
      resize.observe(document.body);
      return;
    }
    if (m.id != null) {
      if (m.method === 'ui/resource-teardown') {
        ready = false;
        window.removeEventListener('message', receive);
        resize.disconnect();
        unmount();
        send({ id: m.id, result: {} });
      } else if (m.method === 'ping') send({ id: m.id, result: {} });
      else if (m.method) send({ id: m.id, error: { code: -32601, message: 'Unknown method' } });
      return;
    }
    switch (m.method) {
      case 'ui/notifications/host-context-changed':
        context(m.params ?? {});
        break;
      case 'ui/notifications/tool-input':
        show('Waiting for the runbook…');
        break;
      case 'ui/notifications/tool-result': {
        const graph =
          m.params?._meta?.['therunbook.app/graph'] ?? m.params?.structuredContent?.graph;
        show(
          graph?.omitted === 'too_large'
            ? 'The graph is too large to include. See the tool response for details.'
            : 'No graph available. See the tool response for details.',
          graph,
          links ? open : undefined,
        );
        break;
      }
      case 'ui/notifications/tool-cancelled':
        show('Tool call cancelled.');
        break;
    }
  }
  window.addEventListener('message', receive);
  send({
    id: 1,
    method: 'ui/initialize',
    params: {
      protocolVersion: version,
      appInfo: { name: 'Runbook graph', version: '1.0.0' },
      appCapabilities: { availableDisplayModes: ['inline'] },
    },
  });
}
