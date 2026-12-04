import { randomUUID } from 'node:crypto';
import Docker from 'dockerode';
import { expect, it, vi } from 'vitest';
import { DockerSandboxBackend } from '../src/docker.ts';
import type { FunctionRuntime } from '@runbook/runner-shared/contracts/function';

const trusted = process.env.RUNNER_TEST_FUNCTION_TRUSTED_IMAGE;
const fixtures = [
  { image: process.env.RUNNER_TEST_FUNCTION_PYTHON_IMAGE,
    runtime: { profile: 'python@3.12', release: '3.12.16', interpreter_path: '/usr/local/bin/python3' },
    source: `
import json, os, socket, sys
from runbook_http import request, record_receipt
assert "RUNBOOK_TEST_SECRET" not in os.environ
try:
    socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    raise AssertionError("IP socket available")
except PermissionError:
    pass
try:
    os.chmod(__file__ if "__file__" in globals() else "/runbook-source/function.py", 0o600)
    raise AssertionError("source is writable")
except OSError as e:
    assert e.errno == 30
reply = request("fixture", "POST", "https://example.test/fixture", {"json": {"value": 7}})
assert reply.json() == {"confirmed": True}
record_receipt(reply.exchange_id, "provider-7")
print("fixture stderr", file=sys.stderr)
print(json.dumps({"outputs": {"count": json.load(sys.stdin)["inputs"]["count"] + 1}}))
` },
  { image: process.env.RUNNER_TEST_FUNCTION_NODE_IMAGE,
    runtime: { profile: 'node@26', release: '26.8.1', interpreter_path: '/usr/local/bin/node' },
    source: `
import { readFileSync, chmodSync } from "node:fs";
import { connect } from "node:net";
import { request, record_receipt } from "/runbook-trusted/function/runbook-http.mjs";
if (process.env.RUNBOOK_TEST_SECRET) throw Error("unexpected environment");
try {
  chmodSync("/runbook-source/function.ts", 0o600);
  throw Error("source is writable");
} catch (error) {
  if (error.code !== "EROFS") throw error;
}
await new Promise<void>((resolve, reject) => {
  const direct = connect(80, "169.254.169.254");
  direct.on("error", (error: NodeJS.ErrnoException) => error.code === "EPERM" ? resolve() : reject(error));
  direct.on("connect", () => reject(Error("IP socket available")));
});
const reply = await request("fixture", "POST", "https://example.test/fixture", {json: {value: 7}});
if (!reply.json().confirmed) throw Error("unexpected response");
await record_receipt(reply.exchange_id, "provider-7");
const input = JSON.parse(readFileSync(0, "utf8")) as {inputs: {count: number}};
console.error("fixture stderr");
console.log(JSON.stringify({outputs: {count: input.inputs.count + 1}}));
` },
] satisfies Array<{ image: string | undefined; runtime: FunctionRuntime; source: string }>;

for (const { image, runtime, source } of fixtures) {
  it.skipIf(!trusted || !image)(`runs ${runtime.profile} with a read-only source and brokered receipt`, async () => {
    const docker = new Docker({ socketPath: process.env.RUNNER_TEST_DOCKER_SOCKET ??
      process.env.DOCKER_HOST?.replace(/^unix:\/\//, '') ?? '/var/run/docker.sock' });
    const gateway = await docker.createContainer({
      Image: trusted!, Entrypoint: ['/usr/local/bin/node', '-e'],
      Cmd: [String.raw`
const assert = require('node:assert/strict');
require('node:http').createServer(async (req, res) => {
  assert.equal(req.headers['proxy-authorization'], 'Basic ' + Buffer.from('runbook:fixture-password').toString('base64'));
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const value = JSON.parse(Buffer.concat(chunks).toString());
  if (req.url === '/v1/request') {
    assert.equal(value.connection, 'fixture');
    assert.equal(value.url, 'https://example.test/fixture');
    assert.deepEqual(JSON.parse(Buffer.from(value.body_base64, 'base64')), {value: 7});
    res.end(JSON.stringify({status: 201, headers: {}, body_base64: Buffer.from('{"confirmed":true}').toString('base64'), exchange_id: 'exchange'}));
  } else {
    assert.equal(req.url, '/v1/record_receipt');
    assert.deepEqual(value, {exchange_id: 'exchange', provider_ref: 'provider-7'});
    res.writeHead(204).end();
  }
}).listen(8888);`],
    });
    const backend = new DockerSandboxBackend(docker, trusted!, gateway.id);
    const id = 'rb-' + randomUUID().replaceAll('-', '').repeat(2);
    await gateway.start();
    const network = await backend.allocateNetwork(id);
    const signal = AbortSignal.timeout(15_000);
    try {
      await expect(backend.requireLocalImage(image!.split('@')[0]!)).rejects.toThrow();
      const sandbox = await backend.startFunction(id, network, image!, { runtime, source }, 12_000,
        { proxy_url: `http://${network.gatewayAddress}:8888/`, listener_secret: 'fixture-password', ca_pem: '' }, signal);
      const info = await docker.getContainer(sandbox.containerId).inspect();
      expect(info.Config).toMatchObject({ Entrypoint: ['/runbook-trusted/helper'], User: '10001:10001' });
      expect(info.HostConfig).toMatchObject({ ReadonlyRootfs: true, PidsLimit: 32, Memory: 512 * 1024 * 1024 });
      expect(info.Mounts).toEqual(expect.arrayContaining([
        expect.objectContaining({ Destination: '/runbook-trusted', RW: false }),
        expect.objectContaining({ Destination: '/runbook-source', RW: false }),
      ]));
      const result = await backend.runFunction(sandbox, runtime, '{"inputs":{"count":1},"operation":null}', 5000, signal);
      expect(result).toMatchObject({ exit_code: 0, stderr: 'fixture stderr\n' });
      expect(JSON.parse(result.stdout)).toEqual({ outputs: { count: 2 } });
    } finally {
      await backend.destroy(id, network);
      await gateway.remove({ force: true });
    }
    expect(await docker.getVolume(`${id}-source`).inspect().catch(() => null)).toBeNull();
  }, 30_000);
}

it.skipIf(!trusted || !fixtures[0]!.image)('stops on function output overflow and rejects a mismatched interpreter', async () => {
  const docker = new Docker({ socketPath: process.env.RUNNER_TEST_DOCKER_SOCKET ??
    process.env.DOCKER_HOST?.replace(/^unix:\/\//, '') ?? '/var/run/docker.sock' });
  const { image, runtime } = fixtures[0]!;
  const backend = new DockerSandboxBackend(docker, trusted!);
  for (const [release, code] of [[runtime.release, 'sandbox.function_output_limit'], ['3.12.0', 'sandbox.function_runtime_mismatch']] as const) {
    const id = 'rb-' + randomUUID().replaceAll('-', '').repeat(2);
    const network = { id: 'none' };
    const signal = AbortSignal.timeout(8000);
    try {
      const sandbox = await backend.startFunction(id, network, image!, { runtime, source: "print('x' * 65537)" },
        7000, { proxy_url: '', listener_secret: '', ca_pem: '' }, signal);
      await expect(backend.runFunction(sandbox, { ...runtime, release }, '{"inputs":{},"operation":null}', 4000, signal))
        .rejects.toMatchObject({ code });
    } finally {
      await backend.destroy(id, network);
    }
  }
}, 25_000);

it.skipIf(!trusted || !fixtures[0]!.image)('kills a detached child when an attempt times out', async () => {
  const docker = new Docker({ socketPath: process.env.RUNNER_TEST_DOCKER_SOCKET ??
    process.env.DOCKER_HOST?.replace(/^unix:\/\//, '') ?? '/var/run/docker.sock' });
  const { image, runtime } = fixtures[0]!;
  const backend = new DockerSandboxBackend(docker, trusted!);
  const id = 'rb-' + randomUUID().replaceAll('-', '').repeat(2);
  const network = { id: 'none' };
  const signal = AbortSignal.timeout(8000);
  try {
    const source = `import os, time
if os.fork() == 0:
    os.setsid()
    open("/workspace/pid", "w").write(str(os.getpid()))
    time.sleep(300)
time.sleep(300)`;
    const sandbox = await backend.startFunction(id, network, image!, { runtime, source }, 7000,
      { proxy_url: '', listener_secret: '', ca_pem: '' }, signal);
    expect(await backend.runFunction(sandbox, runtime, '{"inputs":{},"operation":null}', 400, signal))
      .toMatchObject({ timed_out: true, stdout: '' });
    // A trusted inspection in the fixture checks the PID before container teardown.
    const inspection = await docker.getContainer(sandbox.containerId).exec({
      Cmd: ['/usr/local/bin/python3', '-c',
        'import os; pid = int(open("/workspace/pid").read()); assert not os.path.exists(f"/proc/{pid}")'],
    });
    await inspection.start({ Detach: false });
    await vi.waitFor(async () => expect(await inspection.inspect()).toMatchObject({ ExitCode: 0 }));
  } finally {
    await backend.destroy(id, network);
  }
}, 15_000);
