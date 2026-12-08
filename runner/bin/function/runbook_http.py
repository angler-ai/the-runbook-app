"""Bounded client for the attempt-local Runbook function gateway."""
import base64
import http.client
import json
import os
import socket
from dataclasses import dataclass


class GatewayError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class _Connection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(os.environ["RUNBOOK_FUNCTION_SOCKET"])


@dataclass(frozen=True)
class Response:
    status: int
    headers: dict
    body: bytes
    exchange_id: str | None = None

    def json(self):
        return json.loads(self.body)


def _post(path, payload):
    if not os.environ.get("RUNBOOK_FUNCTION_SOCKET"):
        raise GatewayError("policy_denied", "No connections are available")
    data = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode()
    if len(data) > 384 * 1024:
        raise GatewayError("limit_exceeded", "SDK request too large")
    connection = _Connection("runbook", timeout=15)
    try:
        connection.request("POST", path, data, {"Content-Type": "application/json"})
        reply = connection.getresponse()
        body = reply.read(1408 * 1024 + 1)
        if len(body) > 1408 * 1024:
            raise GatewayError("limit_exceeded", "SDK response too large")
        value = json.loads(body) if body else None
        if not 200 <= reply.status < 300:
            if isinstance(value, dict) and value.get("code") in (
                    "policy_denied", "transport", "limit_exceeded", "function.source_read_changed"):
                raise GatewayError(value["code"], value.get("message", value["code"]))
            raise GatewayError("transport", "Invalid gateway response")
        return value
    except (OSError, ValueError, http.client.HTTPException, KeyError) as error:
        raise GatewayError("transport", "Gateway unavailable") from error
    finally:
        connection.close()


def request(connection, method, url, options=None):
    options = {} if options is None else options
    headers = {name: [value] if isinstance(value, str) else value
               for name, value in options.get("headers", {}).items()}
    body = options.get("body")
    if "json" in options:
        if "body" in options:
            raise ValueError("Select body or json")
        body = json.dumps(options["json"], allow_nan=False).encode()
        if not any(name.lower() == "content-type" for name in headers):
            headers["content-type"] = ["application/json"]
    message = {"connection": connection, "method": method, "url": url, "headers": headers}
    if "auth_placeholder" in options:
        message["auth_placeholder"] = options["auth_placeholder"]
    if body is not None:
        body = body.encode() if isinstance(body, str) else bytes(body)
        if len(body) > 256 * 1024:
            raise GatewayError("limit_exceeded", "Request body too large")
        message["body_base64"] = base64.b64encode(body).decode("ascii")
    value = _post("/v1/request", message)
    return Response(value["status"], value["headers"], base64.b64decode(value["body_base64"], validate=True), value.get("exchange_id"))


def record_receipt(exchange_id, provider_ref):
    if not isinstance(provider_ref, str) or not 0 < len(provider_ref.encode()) <= 512:
        raise ValueError("Invalid provider reference")
    _post("/v1/record_receipt", {"exchange_id": exchange_id, "provider_ref": provider_ref})


def credential_placeholder(connection):
    return _post("/v1/credential_placeholder", {"connection": connection})["placeholder"]


def _read_source(action):
    request = {"action": action}
    chunks = []
    size = 0
    for _ in range(16):
        page = _post("/v1/source_execution", request)
        chunk = base64.b64decode(page["data_base64"], validate=True)
        size += len(chunk)
        if size > 4 * 1024 * 1024 or len(chunk) > 256 * 1024:
            break
        chunks.append(chunk)
        if "continuation" not in page:
            return json.loads(b"".join(chunks))
        request["continuation"] = page["continuation"]
    raise GatewayError("limit_exceeded", "Source execution response limit exceeded")


def source_execution():
    return _read_source("detail")


def source_execution_report():
    return _read_source("report")
