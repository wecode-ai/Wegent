"""Loopback handoff service. Only Python's standard library is required."""

import argparse
import json
import re
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

HOST = "127.0.0.1"
PORT = 47638
REF = "B-703"


def plan(received: bool) -> dict[str, Any]:
    issue = {
        "key": REF,
        "title": f"{REF} · 设备交接",
        "status": "completed" if received else "pending",
        "description": "签收完成" if received else "等待签收",
    }
    action = {"id": "receive", "key": REF, "body": {"ref": REF}}
    return {"issues": [issue], "actions": [] if received else [action]}


def load(file: Path) -> dict[str, Any]:
    if file.exists():
        return json.loads(file.read_text(encoding="utf-8"))
    return {"ref": REF, "event": None, "attempts": 0, "received": 0}


class Handoff(BaseHTTPRequestHandler):
    file: Path
    drop_first: bool

    def allowed(self, path: str) -> bool:
        if (
            self.path == path
            and self.headers.get("Host") == f"{HOST}:{PORT}"
            and "Origin" not in self.headers
        ):
            return True
        self.send_error(403)
        return False

    def respond(self, value: dict[str, Any]) -> None:
        payload = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:
        if self.allowed("/handoff"):
            self.respond(plan(bool(load(self.file)["received"])))

    def do_POST(self) -> None:
        if not self.allowed("/receive"):
            return
        event = self.headers.get("Idempotency-Key", "")
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 8192:
                raise ValueError()
            request = json.loads(self.rfile.read(size))
        except ValueError:
            self.send_error(400)
            return
        record = load(self.file)
        if (
            not re.fullmatch("[0-9a-f]{64}", event)
            or record["event"] not in (None, event)
            or not isinstance(request, dict)
            or request.get("eventId") != event
            or request.get("integration") != "handoff"
            or request.get("id") != "receive"
            or request.get("key") != REF
            or request.get("body") != {"ref": REF}
        ):
            self.send_error(409)
            return

        # The single-threaded demo serializes access to one durable receipt.
        record["event"] = event
        record["attempts"] += 1
        drop = self.drop_first and record["attempts"] == 1
        if not drop:
            record["received"] = 1
        temp = self.file.with_suffix(".tmp")
        temp.write_text(json.dumps(record), encoding="utf-8")
        temp.replace(self.file)
        if drop:
            self.close_connection = True
            return
        self.respond({"received": REF})


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("command", choices=["serve", "inspect"])
    parser.add_argument("--drop-first", action="store_true")
    args = parser.parse_args()
    file = args.directory.resolve() / "handoff-receipt.json"
    if args.command == "inspect":
        print(json.dumps(load(file)))
        return
    file.parent.mkdir(parents=True, exist_ok=True)
    Handoff.file = file
    Handoff.drop_first = args.drop_first
    with HTTPServer((HOST, PORT), Handoff) as server:
        print(f"Ready on {HOST}:{PORT} · {file.parent}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
