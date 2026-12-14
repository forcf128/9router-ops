---
name: 9router-ops
description: Deploy dan jaga 9Router tetap online di VM — instalasi (Node/npm, 9Router, cloudflared, cf-shim, anthropic-proxy, headroom), supervisor supervise.sh, SOP recovery pasca-reset VM, monitor 5 menit diagnosis-only, dan troubleshooting pola yang diketahui (slow tunnel, transient 502, headroom 000, log cloudflared membengkak).
---

# 9Router Ops

Playbook untuk menginstal 9Router di VM Linux dan menjaganya tetap online
melewati reset VM berulang. Dipakai di VM Hatch sejak Oktober 2026
(ratusan reset; terakhir terverifikasi reset #305, 13 Des 2026).

Bahasa: Indonesia. Semua perintah ditujukan untuk shell bash di VM.

## 1. Arsitektur (ringkas)

```
Internet → Cloudflare Tunnel (cloudflared, --edge 127.0.0.1:7844)
  → cf-shim.py (127.0.0.1:7844, CONNECT via egress proxy)
  → anthropic-proxy (127.0.0.1:20128)
  → 9Router (127.0.0.1:20127)
  → provider LLM (sebagian request via headroom 127.0.0.1:8787)
```

| Komponen | Port | Liveness check | Log |
|---|---|---|---|
| 9Router | 20127 | `curl -sf --max-time 5 http://127.0.0.1:20127/login` | `~/.9router-logs/9router.log` |
| anthropic-proxy | 20128 | `curl -sf --max-time 5 http://127.0.0.1:20128/anthropic/health` | `~/.9router-logs/anthropic-proxy.log` |
| cf-shim.py | 7844 | pidfile `~/.9router-logs/cf-shim.pid` + cek cmdline mengandung `cf-shim` | `~/.9router-logs/cf-shim.log` |
| cloudflared | metrics 20241 | `curl -sf --max-time 5 http://127.0.0.1:20241/ready` + metrik `cloudflared_tunnel_ha_connections` | `~/.9router-logs/cloudflared.log` |
| headroom proxy | 8787 | `curl -sf --max-time 5 http://127.0.0.1:8787/livez` | `~/.9router-logs/headroom-proxy.log` |
| supervise.sh | — | `pgrep -f 'supervise\.sh'` (flock, satu instans) | `~/.9router-logs/supervisor.log` |

Versi terverifikasi (13 Des 2026): Node v24.22.1, npm 10.9.4,
Python 3.12.3, 9Router 0.6.1, cloudflared 2026.10.2, headroom 0.45.0.

## 2. Prasyarat

- VM Linux (di sini: Hatch VM, Ubuntu). Home persisten (`~`),
  `/usr` **tidak** persisten — hilang tiap reset VM.
- Node.js ≥ 20, npm, Python ≥ 3.11, `curl`, `flock`, `ss`.
- Egress proxy VM (bila ada): npm butuh CA bundle proxy
  (`~/.npmrc` → `cafile=/run/hatch/egress-tls/ca-bundle.pem`).
  **Jangan** `strict-ssl=false`.
- Akun Cloudflare (Zero Trust) + satu tunnel + satu Public Hostname
  route ke `http://127.0.0.1:20128` + token tunnel.
- Secret yang harus disiapkan sendiri (tidak ada di repo ini):
  token tunnel (`~/.cloudflared-token`, mode 600),
  password dashboard 9Router (dibuat saat login pertama),
  API key 9Router (dibuat di dashboard).

## 3. Instalasi langkah demi langkah

Lihat juga `README.md` (quick-start dengan blok copy-paste).
Urutan yang benar:

1. **Prasyarat**: `node --version && npm --version && python3 --version`.
2. **npm cafile**: tulis `cafile=<path CA bundle egress>` ke `~/.npmrc`.
   (Path di VM ini: `/run/hatch/egress-tls/ca-bundle.pem`.)
3. **9Router**: `npm install -g 9router@latest`, cek `9router --version`
   (terverifikasi 0.6.1).
4. **cloudflared**: download binary linux-amd64 dari
   `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64`
   ke `~/workspace/9router/bin/cloudflared`, `chmod +x`.
   Binary WAJIB di home — `/usr/local/bin` hilang tiap reset.
5. **headroom**: `pip install --user "headroom-ai[proxy]==0.45.0"`.
   Verifikasi dengan `PYTHONPATH` user site-packages (wajib bila root):
   `PYTHONPATH="$(python3 -c 'import site; print(site.getusersitepackages())')" ~/.local/bin/headroom --version`.
6. **File paket**: salin `supervise.sh`, `cf-shim.py`, `cf-shim-ctl.sh`
   ke `~/workspace/9router/`; `anthropic-proxy/server.js` +
   `config.json` ke `~/workspace/anthropic-proxy/`. `chmod +x`
   kedua `.sh`. Validasi: `bash -n supervise.sh`,
   `python3 -m py_compile cf-shim.py`, `node --check server.js`.
7. **Token tunnel**: tulis token ke `~/.cloudflared-token`, `chmod 600`.
8. **Start supervisor** (detached, sekali saja):
   ```bash
   setsid nohup bash ~/workspace/9router/supervise.sh >/dev/null 2>&1 < /dev/null & disown
   ```
9. **Verifikasi** (perintah terpisah, ~1 menit setelah start):
   lokal 20127, 20128, 20241, 8787 harus 200; publik
   `https://<domain-tunnel>/login` harus 200.

### Cara kerja supervise.sh (yang perlu dipahami)

- **flock fd 9** (`~/.9router-logs/supervise.lock`, non-blocking):
  hanya satu supervisor boleh jalan. Lock dilepas kernel saat pemegang
  mati — tidak ada masalah pidfile basi pasca-reset.
  **Setiap child HARUS ditutup fd 9-nya** (prefix `9>&-`): kalau tidak,
  child mewarisi fd lock; supervisor mati tapi child hidup → lock
  nyangkut → supervisor baru ditolak sebagai duplikat.
- **Sanitasi proxy env**: kredensial userinfo di `*_PROXY` dibuang
  (kredensial proxy berotasi cepat; proses long-running yang memegang
  password basi akan kena `fetch connect timeout`). Proxy egress
  mengizinkan CONNECT tanpa auth dari network ini.
- **`NINEROUTER_TLS_ECDH_CURVE=auto`**: default `X25519` bikin TLS ke
  `oidc.us-east-1.amazonaws.com` (login device-code Kiro) kena
  ECONNRESET → `fetch failed`. Nilai `auto` terverifikasi.
- **Liveness 9Router pakai `/login`** (bukan `/v1/models`): `/v1/models`
  butuh ~3,6 dtk di bawah tekanan memori vs batas 5 dtk → restart
  palsu berulang. `/login` halaman statis = cepat.
- **cloudflared**: token lewat env `TUNNEL_TOKEN` (bukan argv) supaya
  tidak kelihatan di `ps`. `--edge 127.0.0.1:7844` (shim, bukan SRV
  DNS). `--protocol http2 --no-autoupdate --metrics 127.0.0.1:20241`.
  Grace period: cloudflared yang baru start tidak di-restart walau
  `/ready` belum 200 — handshake shim → proxy → edge butuh ~30 dtk.
  Restart hanya bila umur > 120 dtk dan belum ready, atau umur > 90 dtk
  dan `cloudflared_tunnel_ha_connections == 0` (metrik, bukan `ss`,
  karena edge pakai QUIC/UDP yang tidak terlihat di `ss -t`).
- **cf-shim pidfile**: setelah reset, PID bisa dipakai ulang proses
  lain — verifikasi cmdline (`/proc/<pid>/cmdline` mengandung
  `cf-shim`), bukan cuma `kill -0`.
- **headroom**: dijalankan dengan `NO_PROXY` bersih (tanpa entri IPv6
  kurung-siku seperti `[::1]` — httpx gagal startup `Invalid port:
  ':1]'` bila NO_PROXY bawaan VM diteruskan) dan `PYTHONPATH` ke user
  site-packages (Python menonaktifkan user site untuk root).
- **anthropic-proxy**: dijalankan dengan `NO_PROXY` bersih juga
  (Node fetch menghormati proxy env).
- **Patch collapse xingchi**: sebelum start 9Router, supervisor
  menjalankan `patch-xingchi-collapse.js` (idempotent, fail-safe).
  Patch menyisipkan ringkasan context di
  `DefaultExecutor.transformRequest` chunk 5330.js, hanya untuk node
  `api.xingchiapi.com` dengan input Responses > 85 item (provider
  menolak >~90 item). Reinstall/update menimpa chunk → patch dipasang
  ulang otomatis di sini. Anchor tidak ketemu = jalan tanpa patch +
  log; jangan paksa. Marker: `xingchi-collapse-v1`.

### Cara kerja cf-shim.py

- Listen `127.0.0.1:7844`. cloudflared menyambung ke sini dengan SNI
  yang benar (karena `--edge 127.0.0.1:7844`).
- Baca SNI dari TLS ClientHello (parse manual), petakan
  `h2.cftunnel.com` → `region1/region2.v2.argotunnel.com` bergantian
  (round-robin).
- Buka `CONNECT <target>:7844` lewat egress proxy (dari env
  `HTTPS_PROXY`/`HTTP_PROXY`; default proxy `198.19.0.1:3128` bila env
  kosong — nilai ini spesifik VM Hatch, sesuaikan bila perlu).
- **Jangan kirim `Proxy-Authorization`**: kredensial proxy berotasi
  cepat; proses long-running akan memegang kredensial basi dan proxy
  menjawab 403. CONNECT tanpa auth diizinkan dari network ini.
- Replay ClientHello yang sudah dibaca, lalu relay dua arah.
- Tidak butuh entri `/etc/hosts` (docstring lama yang menyebut itu
  sudah kedaluwarsa — cloudflared dial ke `--edge` langsung).

### Cara kerja anthropic-proxy

- Node stdlib only. `POST /v1/messages` dan `/anthropic/v1/messages`
  → diterjemahkan ke OpenAI Chat Completions, diteruskan ke 9Router
  20127; balasan (termasuk SSE streaming + tool calls) diterjemahkan
  balik ke format Anthropic.
- `POST /v1/messages/count_tokens` → estimasi kasar (karakter/4).
- `GET /anthropic/health` → liveness buat supervisor.
- Path lain → reverse-proxy apa adanya ke 9Router 20127.
- Auth: `x-api-key` / `Authorization: Bearer` klien diteruskan apa
  adanya sebagai Bearer ke 9Router — hanya pemilik API key 9Router
  yang valid bisa memakai endpoint ini (bukan open relay).
- Pemetaan model (`config.json`): nama ber-`/` diteruskan apa adanya;
  nama ala Claude dipetakan via `modelMap` (termasuk prefix match buat
  nama ber-tanggal); sisanya → `defaultModel`.
  Perhatian: `claude-opus-4-6` → `ag/claude-opus-4-6-thinking` sempat
  ragu (503) di tes provider 4 Des 2026 — bila gagal, ganti mappingnya.

## 4. Menjaga tetap online

- **Supervisor jalan terus**: dialah yang menjaga semua komponen.
  Cek berkala: `pgrep -f 'supervise\.sh'` harus ada; log di
  `~/.9router-logs/supervisor.log`.
- **Monitor 5 menit** (lihat `monitor-cron.md`): job diagnosis-only
  tiap 5 menit, cek URL publik. Sehat → diam. Gangguan → diagnosis
  lengkap → recovery oleh agen utama dari sesi persisten.
  Monitor **tidak pernah** me-restart proses apa pun (proses yang
  di-start dari run monitor akan ikut mati saat run selesai).
- **Jangan** me-restart cloudflared karena tunnel lambat — dia
  registered sendiri lewat retry (lihat pola di bawah).

## 5. SOP recovery pasca-reset VM

Gejala reset: URL publik `530`, uptime VM kecil
(`awk '{print int($1/60)}' /proc/uptime`), supervisor mati,
9Router lokal `000`, cf-shim mati, cloudflared `000`/0 ESTAB.

1. Start supervisor (satu perintah, detached):
   ```bash
   setsid nohup bash ~/workspace/9router/supervise.sh >/dev/null 2>&1 < /dev/null & disown
   ```
2. Verifikasi dengan **perintah pendek terpisah** (JANGAN `sleep`
   panjang di exec — exec dengan `sleep` > ~10 detik bisa kena
   SIGKILL; proses supervisor/child yang di-start via
   `setsid`/`nohup` selamat, tapi sleep-nya mati):
   ```bash
   curl -s -o /dev/null -w "20127:%{http_code} " --max-time 8 http://127.0.0.1:20127/login
   curl -s -o /dev/null -w "20128:%{http_code} " --max-time 8 http://127.0.0.1:20128/login
   curl -s -o /dev/null -w "20241:%{http_code} " --max-time 5 http://127.0.0.1:20241/ready
   curl -s -o /dev/null -w "publik:%{http_code}\n" --max-time 25 -A "Mozilla/5.0" https://<domain-tunnel>/login
   ```
   Ulangi cek sampai semua 200 (biasanya pulih ~2 menit dari start).
3. Bila masih 000 setelah ~1 menit, baca ekor log:
   ```bash
   tail -8 ~/.9router-logs/supervisor.log
   tail -5 ~/.9router-logs/cloudflared.log
   ```
   Supervisor me-reinstall `9router@latest` bila binary hilang
   (~14–16 detik — normal pasca-reset).
4. Catat reset ke log harian + timeline (nomor reset berurutan;
   terakhir terverifikasi #305 pada 13 Des 2026 ~00:34 WIB).

## 6. Troubleshooting — pola yang diketahui

| Gejala | Penyebab | Tindakan |
|---|---|---|
| Publik `530`, uptime VM 1–5 menit, semua mati | VM di-reset | SOP recovery §5. Jangan panik — ini rutin, kadang beberapa kali sehari. |
| Publik `502`, lokal semua 200 | Gangguan sementara jalur tunnel/Cloudflare | **Recheck dulu** sebelum bertindak. Teramati 12 Des 02:14 WIB: publik 502 lalu 200 sendiri tanpa restart apa pun. |
| Publik `502` sesaat setelah start supervisor | Tunnel sudah naik, 9Router masih boot | Tunggu + cek ulang. Bukan kegagalan. |
| Publik `530` 1–2 menit setelah start | Tunnel lambat register: TLS handshake ke edge timeout | **Jangan restart cloudflared.** Teramati: handshake timeout lalu `Registered tunnel connection` sendiri ~10 dtk kemudian. |
| `headroom` `000` saat komponen lain sudah 200 | Headroom lambat naik | Normal — naik sendiri. Cek ulang belakangan. |
| 9Router lokal `000` agak lama padahal proses hidup | 9Router baru start (proses berumur < 10 dtk) | Tunggu; proses butuh waktu init. Cek `ps` + `9router.log` bila ragu. |
| Supervisor sempat hidup sebentar pasca-reset lalu mati | Belum diketahui (teramati reset #303, 12 Des 20:35 WIB: log terakhir `cloudflared alive but not ready after 428s, restarting`) | Start supervisor lagi; bila berulang, baca `supervisor.log` + `cloudflared.log` ekor. |
| `cloudflared.log` membengkak (pernah **1,1 GB**, Des 2026) | Tidak ada rotasi log | Truncate berkala: `: > ~/.9router-logs/cloudflared.log` (aman walau proses menulis; jangan `rm` file yang sedang dibuka). Pantau `du -sh ~/.9router-logs/`. Juga `headroom-proxy.log` pernah 32 MB. |
| `npm install` gagal TLS | CA bundle egress belum dipasang | `~/.npmrc` → `cafile=<path CA bundle>`. Jangan `strict-ssl=false`. |
| `headroom` gagal start (`ModuleNotFoundError`) | `PYTHONPATH` tidak diset saat jalan sebagai root | Supervisor sudah menyetelnya dinamis via `site.getusersitepackages()`. Jangan jalankan headroom manual tanpa itu bila root. |
| `headroom` gagal start (`Invalid port: ':1]'`) | `NO_PROXY` bawaan VM berisi `[::1]` diteruskan ke httpx | Supervisor menyetel `NO_PROXY=localhost,127.0.0.1,::1`. |
| Login Kiro device-code `fetch failed` | `NINEROUTER_TLS_ECDH_CURVE` default `X25519` kena ECONNRESET ke `oidc.us-east-1.amazonaws.com` | Supervisor menyetel `NINEROUTER_TLS_ECDH_CURVE=auto`. |
| Restart palsu 9Router berulang | Liveness check `/v1/models` lambat (~3,6 dtk) vs batas 5 dtk | Supervisor memakai `/login` (halaman statis, cepat). |
| Supervisor baru ditolak sebagai duplikat | Child mewarisi fd lock flock (fd 9) | Semua child di-spawn dengan prefix `9>&-`. |
| `cf-shim` dikira hidup padahal mati | Pidfile basi + PID dipakai ulang proses lain pasca-reset | Supervisor memverifikasi cmdline `/proc/<pid>/cmdline` mengandung `cf-shim`. |
| Zona waktu log berubah-ubah | Jam VM (WIB/UTC) ikut berubah tiap reset | Korelasikan timestamp log dengan `date` saat membaca log. |

## 7. Hal-hal yang JANGAN dilakukan

- **Jangan** `sleep` panjang (> ~10 dtk) di dalam exec — kena SIGKILL.
  Verifikasi lewat perintah pendek terpisah, ulangi sampai hijau.
- **Jangan** `pkill -f` dengan pola yang juga cocok dengan shell
  sendiri (pernah membunuh sesi SSH sendiri). Bunuh berdasarkan PID
  eksak, atau pakai pola bracket (`supervise[.]sh`).
- **Jangan** me-restart cloudflared hanya karena tunnel lambat —
  dia registered sendiri lewat retry.
- **Jangan** menganggap publik `502` sekali cek = komponen mati —
  recheck dulu; transient 502 pulih sendiri.
- **Jangan** menyimpan secret apa pun (token tunnel, password
  dashboard, API key, cookie, `credentials.json`) ke repo/file
  yang ikut ter-commit. Token hanya di `~/.cloudflared-token`
  (mode 600) dan diteruskan via env, bukan argv.
- **Jangan** menaruh file persisten di `/usr` atau `/tmp` —
  hilang tiap reset VM. State persisten di home (`~`).
- **Jangan** ubah interval monitor 5 menit tanpa perintah user
  (keputusan user 5 Okt 2026: deteksi cepat lebih penting).
- **Jangan** patch kode 9Router terinstal (`/usr/lib/node_modules/9router/`)
  untuk kebutuhan ini — patch hilang tiap reinstall `@latest`.
  Perubahan perilaku ditaruh di service terpisah (anthropic-proxy)
  atau supervisor.
- **Jangan** pakai `strict-ssl=false` untuk npm — pakai `cafile`.

## 8. Setelah update 9Router

`npm install -g 9router@latest` bisa mengubah perilaku. Yang berubah
di 0.6.1 (sejak 11 Des 2026): `/v1/models` dari remote wajib API key
(localhost bebas); route API key pindah ke `/api/keys`. Setelah update:
cek `9router --version`, verifikasi login 200 + satu chat nyata,
dan baca catatan rilis bila ada perilaku aneh. Update juga menimpa
chunk 5330.js → patch collapse xingchi hilang; supervisor memasangnya
ulang otomatis saat restart berikutnya (cek marker
`xingchi-collapse-v1` di chunk + baris log-nya). Bila anchor berubah
di versi baru, patch gagal aman (jalan tanpa patch) — sesuaikan regex
anchor di `patch-xingchi-collapse.js` dengan bentuk minified
`transformRequest` yang baru, uji unit + chat panjang, baru pasang.
