#!/usr/bin/env python3
"""cf-shim.py: local TCP relay that tunnels Cloudflare edge connections through
the egress HTTP proxy via CONNECT, preserving end-to-end TLS.

Why: cloudflared dials edge IPs directly (ignores HTTPS_PROXY), but this VM's
gateway mangles direct TLS. The proxy CAN'T be bypassed, so:
  - cloudflared is started with --edge 127.0.0.1:7844, so it connects
    here with the correct SNI (no /etc/hosts entry is needed)
  - this shim reads the SNI from the TLS ClientHello, opens
    CONNECT <sni>:7844 through the egress proxy, then relays bytes.

Run: python3 cf-shim.py  (listens on 127.0.0.1:7844)
"""
import asyncio
import os
import struct
import sys
from urllib.parse import urlparse

LISTEN_HOST = "127.0.0.1"
LISTEN_PORT = 7844
EDGE_PORT = 7844
FALLBACK_SNI = "region1.v2.argotunnel.com"

# cloudflared's h2 transport sends SNI=h2.cftunnel.com but the actual edge
# endpoints are the region hosts (h2.cftunnel.com isn't dialable directly).
# Map known SNIs to dialable targets; unknown SNIs are used as-is.
import itertools
SNI_TARGETS = {
    "h2.cftunnel.com": itertools.cycle([
        "region1.v2.argotunnel.com",
        "region2.v2.argotunnel.com",
    ]),
}


def sni_target(sni: str) -> str:
    cyc = SNI_TARGETS.get(sni)
    if cyc is not None:
        return next(cyc)
    return sni


def proxy_addr():
    """Return (host, port, auth_header). Prefers literal IP to avoid the
    VM's broken DNS when resolving the proxy hostname."""
    for var in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"):
        val = os.environ.get(var)
        if val:
            u = urlparse(val if "://" in val else "http://" + val)
            host = u.hostname or "198.19.0.1"
            # bypass broken DNS: we know hatch-egress-proxy == 198.19.0.1
            if host == "hatch-egress-proxy":
                host = "198.19.0.1"
            auth = None
            if u.username:
                import base64
                creds = f"{u.username}:{u.password or ''}"
                auth = "Proxy-Authorization: Basic " + base64.b64encode(
                    creds.encode()).decode()
            return host, u.port or 3128, auth
    return "198.19.0.1", 3128, None


def parse_sni(data: bytes):
    """Extract SNI hostname from a TLS ClientHello. Returns None on failure."""
    try:
        if len(data) < 5 or data[0] != 0x16:
            return None
        # TLS record header: type(1) version(2) length(2)
        rec_len = struct.unpack(">H", data[3:5])[0]
        hs = data[5:5 + rec_len]
        if len(hs) < 4 or hs[0] != 0x01:  # ClientHello
            return None
        # skip: handshake header(4) + client_version(2) + random(32)
        pos = 4 + 2 + 32
        if pos >= len(hs):
            return None
        # session id
        sid_len = hs[pos]
        pos += 1 + sid_len
        # cipher suites
        cs_len = struct.unpack(">H", hs[pos:pos + 2])[0]
        pos += 2 + cs_len
        # compression methods
        cm_len = hs[pos]
        pos += 1 + cm_len
        # extensions
        ext_total = struct.unpack(">H", hs[pos:pos + 2])[0]
        pos += 2
        end = pos + ext_total
        while pos + 4 <= end and pos + 4 <= len(hs):
            ext_type = struct.unpack(">H", hs[pos:pos + 2])[0]
            ext_len = struct.unpack(">H", hs[pos + 2:pos + 4])[0]
            if ext_type == 0:  # server_name
                sn = hs[pos + 4:pos + 4 + ext_len]
                # list_len(2) + type(1) + name_len(2) + name
                name_len = struct.unpack(">H", sn[3:5])[0]
                return sn[5:5 + name_len].decode("ascii", "ignore")
            pos += 4 + ext_len
    except Exception:
        pass
    return None


async def relay(reader, writer):
    try:
        while True:
            chunk = await reader.read(65536)
            if not chunk:
                break
            writer.write(chunk)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def handle_client(client_r, client_w):
    phost, pport, pauth = proxy_addr()
    try:
        # Peek at the ClientHello to learn the SNI (don't consume yet).
        hello = await asyncio.wait_for(client_r.read(65536), timeout=10)
        if not hello:
            client_w.close()
            return
        sni = parse_sni(hello) or FALLBACK_SNI
        target = sni_target(sni)
        print(f"shim: SNI={sni} -> CONNECT {target}:{EDGE_PORT}",
              file=sys.stderr, flush=True)

        # Open CONNECT tunnel through the egress proxy.
        pr, pw = await asyncio.wait_for(
            asyncio.open_connection(phost, pport), timeout=15)
        req = (f"CONNECT {target}:{EDGE_PORT} HTTP/1.1\r\n"
               f"Host: {target}:{EDGE_PORT}\r\n")
        # NOTE 2026-10-08: JANGAN kirim Proxy-Authorization. Kredensial proxy
        # di env BEROTASI CEPAT (per sesi/proses) — proses long-running seperti
        # shim akan memegang kredensial basi dalam hitungan menit dan proxy
        # menjawab 403 Forbidden untuk auth yang salah. Proxy mengizinkan
        # CONNECT tanpa auth dari network ini (terverifikasi), jadi lewati
        # header auth sepenuhnya agar kebal rotasi kredensial.
        req += "\r\n"
        pw.write(req.encode())
        await pw.drain()
        resp = await asyncio.wait_for(pr.readuntil(b"\r\n\r\n"), timeout=15)
        if b" 200 " not in resp.split(b"\r\n", 1)[0]:
            raise RuntimeError(f"proxy refused CONNECT: {resp[:60]!r}")

        # Replay the buffered ClientHello, then relay both directions.
        pw.write(hello)
        await pw.drain()
        await asyncio.gather(relay(client_r, pw), relay(pr, client_w))
    except Exception as e:
        print(f"shim: client handler error: {type(e).__name__}: {e}",
              file=sys.stderr, flush=True)
    finally:
        try:
            client_w.close()
        except Exception:
            pass


async def main():
    with open(os.path.expanduser("~/.9router-logs/cf-shim.pid"), "w") as f:
        f.write(str(os.getpid()))
    server = await asyncio.start_server(handle_client, LISTEN_HOST, LISTEN_PORT)
    print(f"cf-shim v3 listening on {LISTEN_HOST}:{LISTEN_PORT} "
          f"via proxy {proxy_addr()[0]}:{proxy_addr()[1]}", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
