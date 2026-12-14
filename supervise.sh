#!/bin/bash
# Supervisor untuk 9Router + Cloudflare Tunnel (via cf-shim) + anthropic-proxy + headroom.
# Salinan publik yang dibersihkan dari instalasi pribadi: TIDAK mengandung
# komponen/model tambahan apa pun di luar daftar di atas, dan TIDAK mengandung
# secret (token tunnel dibaca dari ~/.cloudflared-token, mode 600).
# Keeps all alive; main loop every 30s. Logs: ~/.9router-logs/
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
# 2026-11-09: ProxyFetch 9Router membangun undici Agent dengan ecdhCurve dari
# env ini (default "X25519"). X25519 murni bikin TLS ke oidc.us-east-1.amazonaws.com
# (login device-code Kiro) kena ECONNRESET -> "fetch failed" di dialog Connect Kiro.
# "auto" terverifikasi 2026-11-09: register + device_authorization jadi 200.
export NINEROUTER_TLS_ECDH_CURVE=auto
LOGDIR="$HOME/.9router-logs"
mkdir -p "$LOGDIR"

log() { echo "[$(date '+%F %T')] $*" >> "$LOGDIR/supervisor.log"; }

# Anti-duplikat (2026-10-12): hanya satu supervisor boleh jalan dalam satu waktu.
# flock non-blocking; lock dilepas otomatis oleh kernel saat proses pemegang mati,
# jadi tidak ada masalah pidfile basi pasca-reset VM (tidak seperti pidfile biasa).
# PENTING (2026-10-16): fd lock (9) HARUS ditutup di setiap child yang di-spawn
# (prefix 9>&-). Kalau tidak, child mewarisi fd-nya; saat supervisor mati tapi
# child masih hidup, lock nyangkut dan supervisor baru ditolak sebagai duplikat
# (ditemukan saat uji watchdog: 9router/cf-shim/cloudflared menahan lock).
exec 9>"$LOGDIR/supervise.lock"
if ! flock -n 9; then
  echo "[$(date '+%F %T')] supervisor duplikat ditolak (satu sudah jalan)" >> "$LOGDIR/supervisor.log"
  exit 0
fi

log "supervisor started (pid $$)"

# 2026-10-20: buang kredensial proxy dari env (kebal rotasi). Proxy egress
# mengizinkan CONNECT tanpa auth dari network ini (terverifikasi 2026-10-08
# di cf-shim.py; cf-shim tidak pernah kirim Proxy-Authorization sejak itu).
# Latar: ProxyFetch 9Router fallback ke $HTTPS_PROXY walau semua proxy pool
# dimatikan di dashboard; kredensial env berotasi cepat sehingga proses
# long-running pegang password basi -> "fetch connect timeout", sedangkan
# direct egress mati di sandbox ini -> request nyangkut total. Tanpa userinfo
# di URL, undici tidak kirim Proxy-Authorization -> kebal rotasi selamanya.
for _pv in HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy; do
  _pval="${!_pv:-}"
  if [[ "$_pval" =~ ^(https?://)[^@]+@(.+)$ ]]; then
    export "$_pv"="${BASH_REMATCH[1]}${BASH_REMATCH[2]}"
  fi
done
unset _pv _pval
log "proxy env sanitized (credentials stripped, rotation-immune)"

# 2026-10-21: binary cloudflared disimpan di home (persisten; /usr/local/bin
# hilang tiap reset VM -> "nohup: failed to run command 'cloudflared'").
# supervise.sh memanggil bare `cloudflared`, jadi PATH ini menunjuk ke sana.
export PATH="$HOME/workspace/9router/bin:$PATH"

while true; do
  # --- 9router ---
  # Liveness check uses lightweight /login (2026-10-02, user choice): the old
  # /v1/models check took ~3.6s under memory pressure vs a 5s limit, causing
  # spurious restarts (13x in one morning). /login is a static page = fast.
  if ! curl -sf --max-time 5 http://127.0.0.1:20127/login >/dev/null 2>&1; then
    log "9router down, (re)starting"
    pkill -f '9router -p 20127' 2>/dev/null
    sleep 1
    # VM replacement wipes /usr/bin (npm -g gone); reinstall if binary missing
    if ! command -v 9router >/dev/null 2>&1; then
      log "9router binary missing, reinstalling 9router@latest"
      npm install -g 9router@latest >>"$LOGDIR/supervisor.log" 2>&1
    fi
    # 2026-12-15: patch collapse context khusus node xingchi — provider
    # menolak request >~90 item percakapan, chat panjang Hermes/OpenCode/
    # Claude Code jadi harus /compact manual. Patch menyisipkan ringkasan
    # item lama di DefaultExecutor.transformRequest, hanya untuk
    # api.xingchiapi.com. Reinstall/update menimpa chunk, jadi pasang ulang
    # di sini sebelum start. Fail-safe: gagal = jalan tanpa patch.
    if [ -f "$HOME/workspace/9router/patch-xingchi-collapse.js" ]; then
      node "$HOME/workspace/9router/patch-xingchi-collapse.js" >>"$LOGDIR/supervisor.log" 2>&1 \
        || log "xingchi-collapse patch tidak terpasang, 9router jalan tanpa patch"
    fi
# INITIAL_PASSWORD removed 2026-10-01: value contained shell-special chars (syntax error); not needed since DB password exists
    9>&- nohup 9router -p 20127 -H 127.0.0.1 -n --skip-update >>"$LOGDIR/9router.log" 2>&1 &
    unset INITIAL_PASSWORD
  fi

  # --- anthropic-proxy: Anthropic Messages API translator + reverse proxy ---
  # 2026-12-08: listens on 20128 (public-facing via tunnel); routes
  # /v1/messages + /anthropic/* to the translator, everything else proxies
  # to 9router on 20127. Node fetch honors proxy env, so NO_PROXY must be
  # clean (same [::1] footgun as headroom) or upstream calls fail.
  if ! curl -sf --max-time 5 http://127.0.0.1:20128/anthropic/health >/dev/null 2>&1; then
    log "anthropic-proxy down, (re)starting"
    pkill -f 'anthropic-proxy/server[.]js' 2>/dev/null
    sleep 1
    9>&- setsid nohup env NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1 \
      node "$HOME/workspace/anthropic-proxy/server.js" \
      >>"$LOGDIR/anthropic-proxy.log" 2>&1 < /dev/null &
  fi

  # --- Cloudflare Tunnel via local shim (the only public path) ---
  # cloudflared ignores HTTPS_PROXY and the gateway mangles direct TLS, so
  # cf-shim.py relays edge connections through the egress proxy via CONNECT.
  # Needs token in ~/.cloudflared-token (mode 600).
  if [ -f "$HOME/.cloudflared-token" ]; then
    # ensure the shim is up (it writes its own pidfile; no pkill footgun here
    # since our own cmdline never contains the shim's name).
    # NOTE 2026-10-08: after a VM reset, PIDs get reused — a stale pidfile can
    # pass kill -0 while belonging to a DIFFERENT process (seen: pidfile said
    # 1723 = shim, but 1723 was actually 9router). So verify the cmdline too.
    SHIM_PIDFILE="$LOGDIR/cf-shim.pid"
    SHIM_PID="$(cat "$SHIM_PIDFILE" 2>/dev/null || true)"
    if ! { [ -n "$SHIM_PID" ] && kill -0 "$SHIM_PID" 2>/dev/null && tr '\0' ' ' < "/proc/$SHIM_PID/cmdline" 2>/dev/null | grep -q "cf-shim"; }; then
      log "cf-shim down, (re)starting"
      rm -f "$SHIM_PIDFILE"
      9>&- "$HOME/workspace/9router/cf-shim-ctl.sh" start >>"$LOGDIR/supervisor.log" 2>&1
    fi
    if pgrep -f 'cloudflare[d] tunnel' >/dev/null 2>&1; then
      CF_PID=$(pgrep -f 'cloudflare[d] tunnel' | head -1)
      CF_BORN=$(stat -c %Y "/proc/$CF_PID" 2>/dev/null || echo 0)
      CF_AGE=$(( $(date +%s) - CF_BORN ))
      if ! curl -sf --max-time 5 http://127.0.0.1:20241/ready >/dev/null 2>&1; then
        # Grace period (2026-10-08): the shim -> egress proxy -> edge
        # handshake takes ~30s; killing a fresh cloudflared for "not ready"
        # caused a restart loop that killed a just-registered tunnel.
        # Only restart if up >120s and still not ready.
        if [ "$CF_AGE" -gt 120 ]; then
          log "cloudflared alive but not ready after ${CF_AGE}s, restarting"
          pkill -f 'cloudflare[d] tunnel' 2>/dev/null
          sleep 2
        fi
      else
        # metrics /ready can be 200 while the tunnel is stuck with no
        # edge connection (seen 2026-10-04). ss-based ESTAB counting is
        # unreliable (edge uses QUIC/UDP, invisible to ss -t; 2026-10-07)
        # -> use the ha_connections metric instead: 0 = truly wedged.
        CF_HA=$(curl -s --max-time 5 http://127.0.0.1:20241/metrics 2>/dev/null | awk '/^cloudflared_tunnel_ha_connections/{print $2; exit}' || true)
        if [ "$CF_AGE" -gt 90 ] && [ "${CF_HA:-1}" = "0" ]; then
          log "cloudflared stuck (up ${CF_AGE}s, 0 edge conns), restarting"
          pkill -f 'cloudflare[d] tunnel' 2>/dev/null
          sleep 2
        fi
      fi
    fi
    if ! pgrep -f 'cloudflare[d] tunnel' >/dev/null 2>&1; then
      log "cloudflared down, (re)starting"
      CF_TOKEN=$(cat "$HOME/.cloudflared-token" 2>/dev/null | tr -d '[:space:]')
      if [ -n "$CF_TOKEN" ]; then
        # --edge points at the local shim (avoids broken SRV DNS); the shim
        # routes to the real edge through the egress proxy via CONNECT.
        # Token lewat env TUNNEL_TOKEN (didukung resmi cloudflared, lihat
        # `cloudflared tunnel run --help`) supaya nilainya tidak kelihatan
        # di `ps`/log. Command line ps bisa dibaca proses mana pun di VM.
        # Prefix VAR=... di shell menaruhnya di environment TANPA muncul di argv.
        9>&- TUNNEL_TOKEN="$CF_TOKEN" setsid nohup cloudflared tunnel --protocol http2 --no-autoupdate \
          --edge 127.0.0.1:7844 \
          --metrics 127.0.0.1:20241 run \
          >>"$LOGDIR/cloudflared.log" 2>&1 < /dev/null &
        unset CF_TOKEN
        sleep 12
        if curl -sf --max-time 5 http://127.0.0.1:20241/ready >/dev/null 2>&1; then
          log "cloudflared tunnel registered and ready"
        else
          log "cloudflared started but not ready yet (see cloudflared.log)"
        fi
      else
        log "cloudflared token file empty, skipping"
      fi
    fi
  else
    log "no ~/.cloudflared-token, public path disabled"
  fi

  # --- headroom proxy: context compression for 9Router "Compress tool output" ---
  # 2026-11-23: headroom-ai[proxy] 0.45.0 di-install ke ~/.local (pip --user).
  # 9Router meneruskan request LLM lewat http://localhost:8787; headroom
  # mengompres tool output sebelum diteruskan ke upstream (hemat 60-90% token).
  # WAJIB: NO_PROXY bersih (tanpa entri IPv6 kurung-siku seperti [::1]) —
  # httpx di headroom gagal startup "Invalid port: ':1]'" bila NO_PROXY bawaan
  # VM (berisi [::1],[fd8b:...]) diteruskan. Proxy egress tetap dipakai
  # (sudah disanitasi di atas) untuk akses upstream.
  # WAJIB: PYTHONPATH ke user site-packages — supervisor jalan sebagai root,
  # dan Python menonaktifkan user site untuk root (ENABLE_USER_SITE=False),
  # sehingga `import headroom` gagal (ModuleNotFoundError) tanpa ini.
  # Dihitung dinamis via site.getusersitepackages() agar selamat dari
  # ganti versi Python. (Reset #85, 24 Nov 2026.)
  if ! curl -sf --max-time 5 http://127.0.0.1:8787/livez >/dev/null 2>&1; then
    log "headroom proxy down, (re)starting"
    pkill -f 'headroom proxy' 2>/dev/null
    sleep 1
    9>&- setsid nohup env NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1 \
      PYTHONPATH="$(python3 -c 'import site; print(site.getusersitepackages())')" \
      "$HOME/.local/bin/headroom" proxy --host 127.0.0.1 --port 8787 \
      >>"$LOGDIR/headroom-proxy.log" 2>&1 < /dev/null &
  fi

  sleep 30
done
