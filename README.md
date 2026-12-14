# 9Router Ops — Deploy & Jaga 9Router Tetap Online di VM

Paket ini berisi **dokumentasi + kode** untuk menginstal 9Router di sebuah VM
Linux dan menjaganya tetap online, persis seperti yang berjalan di VM ini
sejak Oktober 2026 (melewati ratusan reset VM — terakhir terverifikasi
reset #305 pada 13 Des 2026, pulih dalam ~2 menit).

**Yang ada di paket ini:**

| File | Isi |
|---|---|
| `README.md` | Dokumen ini — arsitektur + quick-start |
| `SKILL.md` | Playbook lengkap (instalasi, operasi, recovery, troubleshooting) |
| `supervise.sh` | Supervisor: menjaga semua komponen tetap hidup |
| `cf-shim.py` | Shim TCP: cloudflared → egress proxy via CONNECT |
| `cf-shim-ctl.sh` | Start/stop `cf-shim.py` via pidfile |
| `anthropic-proxy/server.js` | Translator Anthropic Messages API → OpenAI (untuk Claude Code) |
| `anthropic-proxy/config.json` | Konfigurasi translator (upstream + pemetaan model) |
| `monitor-cron.md` | Definisi job monitor 5 menit (diagnosis-only) |

**Yang TIDAK ada di paket ini (sengaja):** database 9Router
(`~/.9router/db/data.sqlite`, berisi API key + kredensial provider),
password dashboard, token tunnel Cloudflare (`~/.cloudflared-token`),
dan `~/.cloudflared/credentials.json`. Semua itu dibuat di mesinmu sendiri
dan **tidak boleh** masuk repo. Lihat bagian "Secret — baca dulu".

## Arsitektur

```
Internet
   │  https://<domain-tunnel-kamu>/login
   ▼
Cloudflare Tunnel (cloudflared, --edge 127.0.0.1:7844)
   │  metrics :20241/ready
   ▼
cf-shim.py (127.0.0.1:7844) ──CONNECT──▶ egress proxy VM ──▶ edge Cloudflare
   │
   ▼
anthropic-proxy (127.0.0.1:20128) ──▶ 9Router (127.0.0.1:20127)
   │   /v1/messages → diterjemahkan ke /v1/chat/completions
   │   path lain → reverse-proxy apa adanya ke 9Router
   ▼
9Router ──▶ provider LLM (via egress proxy; request LLM tertentu
   │         dilewatkan headroom proxy 127.0.0.1:8787 buat kompres
   ▼         output tool — hemat token)
Internet (provider LLM)
```

### Komponen + port

| Komponen | Port | Fungsi |
|---|---|---|
| 9Router | `127.0.0.1:20127` | Router LLM (dashboard + API OpenAI-compatible). Liveness: `GET /login` |
| anthropic-proxy | `127.0.0.1:20128` | Translator Anthropic → OpenAI + reverse proxy ke 9Router. Liveness: `GET /anthropic/health` |
| cf-shim.py | `127.0.0.1:7844` | Relay TCP: baca SNI dari ClientHello, CONNECT ke edge lewat egress proxy |
| cloudflared | metrics `127.0.0.1:20241` | Tunnel Cloudflare. Liveness: `GET /ready` + metrik `cloudflared_tunnel_ha_connections` |
| headroom proxy | `127.0.0.1:8787` | Kompres output tool sebelum diteruskan (hemat token). Liveness: `GET /livez` |

Semua komponen dijaga oleh **`supervise.sh`** (loop tiap 30 detik):
cek liveness → restart bila mati → reinstall `9router@latest` bila binary
hilang (binary npm di `/usr` ikut terhapus tiap VM di-reset).
Satu supervisor saja yang boleh jalan (flock).

### Versi yang terverifikasi jalan (13 Des 2026)

- Node.js **v24.22.1**, npm **10.9.4**, Python **3.12.3**
- 9Router **0.6.1** (`npm install -g 9router@latest`)
- cloudflared **2026.10.2**
- headroom **0.45.0** (`pip install --user "headroom-ai[proxy]"`)

## Secret — baca dulu

Sebelum instalasi, siapkan ini di mesinmu sendiri. **Jangan pernah**
menulis nilainya ke repo, chat, atau file yang ikut ter-commit:

1. **Token tunnel Cloudflare** — buat tunnel di dashboard Cloudflare
   Zero Trust (Networks → Tunnels), tambahkan Public Hostname route ke
   `http://127.0.0.1:20128`, lalu ambil tokennya
   (`cloudflared tunnel token <nama-tunnel>` atau dari halaman tunnel).
   Simpan di `~/.cloudflared-token` (mode 600, satu baris, tanpa spasi).
   Supervisor membaca file ini dan meneruskan token lewat env `TUNNEL_TOKEN`
   (tidak muncul di `ps`/log).
2. **Password dashboard 9Router** — dibuat saat pertama kali login ke
   dashboard web 9Router. Simpan di password manager / file mode 600
   milikmu sendiri. 9Router menyimpannya di databasenya sendiri;
   `supervise.sh` tidak memakainya.
3. **API key 9Router** — dibuat di dashboard (menu API Keys). Dipakai
   klien (mis. Claude Code) sebagai `ANTHROPIC_API_KEY` / Bearer.
   Jangan taruh di file repo.

File yang mengandung secret dan **tidak boleh** di-copy ke repo:
`~/.cloudflared-token`, `~/.cloudflared/credentials.json`,
`~/.cloudflared/config.yml`, `~/.9router/db/data.sqlite`,
`~/.9router-dashboard-pass`.

## Prompt siap pakai (buat Muse lain)

Mau pasang ini di server lain pakai Muse lain? Salin blok di bawah apa
adanya, kirim ke Muse tersebut:

```text
Tolong instal 9Router di server Linux ini (Ubuntu/Debian) mengikuti
repo https://github.com/forcf128/9router-ops, supaya hasilnya sama
seperti setup di repo itu.

Cara kerja:
1. Clone repo di atas, lalu baca README.md dan SKILL.md sampai habis
   sebelum menjalankan perintah apa pun.
2. Ikuti quick-start di README (langkah 0-10) secara berurutan,
   dengan penyesuaian di bawah.
3. Penyesuaian penting:
   - Langkah npm cafile HANYA berlaku di VM Hatch — lewati kalau npm
     di server ini sudah bisa akses registry langsung.
   - cf-shim.py HANYA dibutuhkan kalau server ini internetnya lewat
     egress proxy (cek: apakah ada variabel HTTPS_PROXY, dan apakah
     cloudflared bisa konek langsung). Kalau internet server langsung,
     hapus jalur cf-shim dari supervise.sh (hapus blok shim dan flag
     --edge 127.0.0.1:7844) supaya cloudflared konek langsung ke edge
     Cloudflare.
4. Secret: token tunnel Cloudflare (minta ke saya; simpan di
   ~/.cloudflared-token, mode 600). Kalau tunnel belum ada, pandu saya
   membuatnya di dashboard Cloudflare Zero Trust dengan Public Hostname
   route ke http://127.0.0.1:20128. Password dashboard dan API key
   9Router dibuat setelah instalasi. Jangan pernah menulis nilai
   secret ke repo, chat, atau file apa pun yang ikut ter-commit.
5. Setelah semua komponen jalan, verifikasi dengan curl seperti di
   README langkah 9 — semua harus 200 — lalu laporkan URL publik dan
   status tiap komponen.

Kalau ada yang belum jelas (akses SSH, token tunnel, atau domain),
tanyakan dulu sebelum lanjut.
```

## Quick-start

Semua blok di bawah bisa di-copy-paste langsung. Jalankan berurutan.
Sesuaikan `TUNNEL_DOMAIN` dengan hostname tunnel milikmu.

### 0. Variabel (isi dulu)

```bash
TUNNEL_DOMAIN="nama-tunnel-kamu.example.com"
```

### 1. Cek prasyarat

```bash
node --version && npm --version && python3 --version && curl --version | head -1
```

Butuh: Node.js ≥ 20, npm, Python ≥ 3.11, `curl`, `flock`, `ss`.
VM ini memakai Node v24.22.1, npm 10.9.4, Python 3.12.3.

### 2. npm lewat egress proxy (khusus VM Hatch)

VM ini punya egress proxy dengan CA sendiri. Tanpa ini `npm install`
gagal verifikasi TLS. **Jangan** pakai `strict-ssl=false`.

```bash
printf 'cafile=/run/hatch/egress-tls/ca-bundle.pem\n' >> ~/.npmrc
cat ~/.npmrc
```

> Catatan: path `/run/hatch/egress-tls/ca-bundle.pem` spesifik untuk
> VM Hatch. Di mesin lain, sesuaikan dengan CA bundle egress-mu
> (atau lewati langkah ini bila npm sudah bisa akses registry langsung).

### 3. Install 9Router

```bash
npm install -g 9router@latest
9router --version
```

### 4. Download cloudflared (binary persisten di home, bukan /usr)

`/usr` hilang tiap VM di-reset — simpan binary di home supaya selamat.

```bash
mkdir -p ~/workspace/9router/bin
curl -L -o ~/workspace/9router/bin/cloudflared \
  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
chmod +x ~/workspace/9router/bin/cloudflared
~/workspace/9router/bin/cloudflared --version
```

### 5. Install headroom (kompres output tool, opsional tapi dipakai di sini)

```bash
pip install --user "headroom-ai[proxy]==0.45.0"
PYTHONPATH="$(python3 -c 'import site; print(site.getusersitepackages())')" \
  ~/.local/bin/headroom --version
```

> headroom harus dijalankan dengan `PYTHONPATH` ke user site-packages
> bila proses induk jalan sebagai root (Python menonaktifkan user site
> untuk root). `supervise.sh` sudah mengurus ini — jangan jalankan
> headroom manual tanpa `PYTHONPATH` bila kamu root.

### 6. Pasang file-file dari paket ini

```bash
mkdir -p ~/workspace/9router ~/workspace/anthropic-proxy ~/.9router-logs
cp 9router-ops/supervise.sh ~/workspace/9router/supervise.sh
cp 9router-ops/patch-xingchi-collapse.js ~/workspace/9router/patch-xingchi-collapse.js
cp 9router-ops/cf-shim.py ~/workspace/9router/cf-shim.py
cp 9router-ops/cf-shim-ctl.sh ~/workspace/9router/cf-shim-ctl.sh
cp 9router-ops/anthropic-proxy/server.js ~/workspace/anthropic-proxy/server.js
cp 9router-ops/anthropic-proxy/config.json ~/workspace/anthropic-proxy/config.json
chmod +x ~/workspace/9router/supervise.sh ~/workspace/9router/cf-shim-ctl.sh
bash -n ~/workspace/9router/supervise.sh && echo "supervise.sh OK"
node --check ~/workspace/9router/patch-xingchi-collapse.js && echo "patch-xingchi-collapse.js OK"
python3 -m py_compile ~/workspace/9router/cf-shim.py && echo "cf-shim.py OK"
node --check ~/workspace/anthropic-proxy/server.js && echo "server.js OK"
```

### 7. Simpan token tunnel (mode 600)

```bash
printf '%s' "PASTE_TOKEN_TUNNEL_KAMU_DI_SINI" > ~/.cloudflared-token
chmod 600 ~/.cloudflared-token
wc -c ~/.cloudflared-token
```

### 8. Start supervisor (sekali saja; dia yang menjaga sisanya)

```bash
setsid nohup bash ~/workspace/9router/supervise.sh >/dev/null 2>&1 < /dev/null & disown
pgrep -f "supervise.sh"
```

> Jangan pakai `sleep` panjang di perintah yang sama — supervisor
> di-start detached, verifikasi dilakukan di perintah terpisah.

### 9. Verifikasi (perintah terpisah, beri waktu ~1 menit buat boot)

```bash
curl -s -o /dev/null -w "9router lokal: %{http_code}\n" --max-time 8 http://127.0.0.1:20127/login
curl -s -o /dev/null -w "anthropic-proxy: %{http_code}\n" --max-time 8 http://127.0.0.1:20128/login
curl -s -o /dev/null -w "cloudflared metrics: %{http_code}\n" --max-time 5 http://127.0.0.1:20241/ready
curl -s -o /dev/null -w "headroom: %{http_code}\n" --max-time 5 http://127.0.0.1:8787/livez
curl -s -o /dev/null -w "publik: %{http_code}\n" --max-time 25 -A "Mozilla/5.0" "https://$TUNNEL_DOMAIN/login"
```

Semua harus `200`. Pengecualian yang normal sesaat setelah boot:

- `headroom` sempat `000` lalu naik sendiri (jangan panik, cek ulang).
- Publik sempat `502` saat tunnel sudah naik tapi 9Router masih boot.
- Publik sempat `530` 1–2 menit saat tunnel lambat register
  (TLS handshake ke edge timeout, lalu registered sendiri lewat retry —
  **jangan** restart cloudflared manual untuk ini).

### 10. Buka dashboard & buat API key

```bash
echo "https://$TUNNEL_DOMAIN/login"
```

Login pertama: buat password dashboard. Lalu buat API key di dashboard
(menu API Keys) untuk dipakai klien.

## Pakai dengan Claude Code

```bash
export ANTHROPIC_BASE_URL="https://$TUNNEL_DOMAIN/anthropic"
export ANTHROPIC_API_KEY="<API key 9Router dari dashboard>"
export ANTHROPIC_MODEL="claude-sonnet-4-5"
claude
```

Tanpa prefix `/anthropic` juga bisa:
`ANTHROPIC_BASE_URL="https://$TUNNEL_DOMAIN"`.
Nama model ber-`/` (mis. `100m/deepseek-v4.1-flash-free`) diteruskan
apa adanya; nama ala Claude dipetakan lewat `anthropic-proxy/config.json`
(default: `kiro/claude-sonnet-4-5`). Ubah `config.json` lalu restart
anthropic-proxy (atau tunggu supervisor me-restart).

## Perawatan rutin

- **Log membengkak:** `~/.9router-logs/cloudflared.log` pernah mencapai
  **1,1 GB** (Des 2026) karena tidak ada rotasi. Bersihkan berkala:
  ```bash
  du -sh ~/.9router-logs/
  : > ~/.9router-logs/cloudflared.log
  ```
  (truncate dengan `: >` aman walau proses sedang menulis; jangan
  `rm` file log yang sedang dibuka proses.)
- **Monitor 5 menit:** pasang job monitor diagnosis-only sesuai
  `monitor-cron.md`. Monitor hanya mendiagnosis — recovery dilakukan
  agen utama dari sesi persisten.
- **Setelah update 9Router** (`npm install -g 9router@latest`): cek
  perilaku berubah (mis. di 0.6.1, `/v1/models` dari remote wajib API
  key, dan route API key pindah ke `/api/keys`).
- **Patch collapse context xingchi** (`patch-xingchi-collapse.js`,
  sejak 15 Des 2026): provider xingchi menolak request Responses API
  dengan item percakapan >~90, jadi chat panjang harus `/compact`
  manual. Patch ini menyisipkan ringkasan item lama jadi satu blok teks
  di `DefaultExecutor.transformRequest`, **hanya** untuk node dengan
  baseUrl `api.xingchiapi.com` dan input > 85 item; provider lain,
  streaming, retry, dan header tidak disentuh. Fail-safe: anchor tidak
  ketemu (mis. setelah update besar) = 9Router jalan tanpa patch,
  tercatat di `supervisor.log`. Supervisor memasangnya otomatis
  sebelum start 9Router, jadi selamat dari reset VM dan reinstall.
  Di server tanpa supervisor ini, pasang manual setelah tiap update:
  `node patch-xingchi-collapse.js` lalu restart 9Router.

## Bila VM di-reset

Ini kejadian rutin di VM ini (kadang beberapa kali sehari). Gejalanya:
publik `530`, uptime VM kecil (`awk '{print int($1/60)}' /proc/uptime`),
semua proses mati, binary 9Router hilang dari `/usr`. Pulih dengan
**satu perintah** (langkah 8 di atas) — supervisor me-reinstall 9Router
(~14 detik) lalu menaikkan semua komponen. Detail lengkap + pola
troubleshooting ada di `SKILL.md`.
