#!/usr/bin/env python3
"""Borde TLS local para pruebas de la imagen, con el contrato público de Railway."""
import http.client
import ssl
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

upstream_port, host, certificate, key, address_file = sys.argv[1:]
connection_headers = {"connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade"}
edge_headers = {"host", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"}


class EdgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def proxy(self):
        headers = {name: value for name, value in self.headers.items()
                   if name.lower() not in connection_headers | edge_headers | {"origin"}}
        if self.headers.get("Origin"):
            headers["Origin"] = (f"https://{host}" if self.headers["Origin"] == f"https://{self.headers['Host']}"
                                 else self.headers["Origin"])
        headers.update({"Host": host, "X-Forwarded-Host": host, "X-Forwarded-Proto": "https",
                        "X-Real-IP": self.client_address[0]})
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        upstream = http.client.HTTPConnection("127.0.0.1", int(upstream_port), timeout=30)
        try:
            try:
                upstream.request(self.command, self.path, body or None, headers)
            except (BrokenPipeError, ConnectionResetError):
                # Kestrel can send a response and stop reading a rejected upload before the proxy finishes writing.
                pass
            response = upstream.getresponse()
            data = response.read()
            self.send_response(response.status)
            for name, value in response.getheaders():
                if name.lower() not in connection_headers | {"date", "server", "content-length"}:
                    self.send_header(name, value)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        finally:
            upstream.close()

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = proxy

    def log_message(self, *_):
        pass


with ThreadingHTTPServer(("127.0.0.1", 0), EdgeHandler) as edge:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate, key)
    edge.socket = context.wrap_socket(edge.socket, server_side=True)
    Path(address_file).write_text(f"https://127.0.0.1:{edge.server_port}")
    edge.serve_forever()
