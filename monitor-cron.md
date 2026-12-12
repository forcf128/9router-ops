# Monitor URL Publik 9Router — definisi job (diagnosis-only)

Job ini mengecek URL publik 9Router tiap **5 menit** dan hanya
**mendiagnosis** — tidak pernah me-restart, men-start, atau me-kill
proses apa pun. Recovery dilakukan agen utama dari sesi persisten
yang menerima laporan job ini.

> Interval 5 menit adalah keputusan user (5 Okt 2026): deteksi outage
> cepat lebih penting daripada hemat token. Jangan ubah tanpa perintah user.

## Definisi job (template)

Sesuaikan `chat_id` pengiriman laporan dan `domain` dengan instalasi
masing-masing. Format mengikuti job interval pada umumnya (frontmatter
YAML + badan instruksi):

```yaml
---
id: pantau-9router-url
title: Pemantau URL publik 9Router
enabled: true
mode: task
schedule:
  kind: interval
  timezone: Asia/Jakarta
  every: 5m
timeout_secs: 1800
delivery:
  - chat_id: <CHAT_ID_TUJUAN_LAPORAN>
---
```

Badan instruksi job (salin dan sesuaikan `<domain-tunnel>`):

```text
Pantau URL publik 9Router. Bahasa: Indonesia.

PERAN: kamu hanya DIAGNOSIS, bukan recovery. JANGAN PERNAH me-restart,
men-start, atau me-kill proses apa pun (supervisor, 9router, cf-shim,
cloudflared, headroom) — proses yang kamu start akan ikut mati saat run
ini selesai (runtime membersihkan process tree). Recovery dilakukan oleh
agen utama saat menerima laporanmu, dari sesinya yang persisten.

LANGKAH 1 — Cek kesehatan:
  a. URL publik:
     curl -s -o /dev/null -w "%{http_code}" --max-time 25 \
       https://<domain-tunnel>/login
- Jika URL 200: selesai. JANGAN kirim notifikasi apa pun ke user.

LANGKAH 2 — Jika URL bukan 200, kumpulkan diagnosis (HANYA baca,
tanpa mengubah apa pun di sistem):
  - Kode HTTP yang didapat pada cek pertama.
  - Supervisor: pgrep -f 'supervise\.sh' → jalan (sebutkan PID) atau mati.
  - 9router lokal: curl -s -o /dev/null -w "%{http_code}" --max-time 8 \
      http://127.0.0.1:20127/login
    (boleh juga cek 20128/login — lewat anthropic-proxy.)
  - cf-shim: baca PID dari ~/.9router-logs/cf-shim.pid lalu kill -0 →
    hidup, atau mati/hilang. (Perhatian: PID bisa dipakai ulang proses
    lain pasca-reset — verifikasi cmdline bila ragu.)
  - cloudflared: curl -s -o /dev/null -w "%{http_code}" --max-time 5 \
      http://127.0.0.1:20241/ready ; hitung koneksi ESTABLISHED milik
      prosesnya (ss -tnp 2>/dev/null | grep cloudflared | grep -c ESTAB)
      — proses hidup tapi 0 ESTABLISHED = tunnel macet.
  - headroom: curl -s -o /dev/null -w "%{http_code}" --max-time 5 \
      http://127.0.0.1:8787/livez (000 sesaat setelah boot = normal,
      naik sendiri.)
  - Uptime VM: awk '{print int($1/60)}' /proc/uptime
    (kecil = baru di-reset).
  - 8 baris terakhir ~/.9router-logs/supervisor.log
    (JANGAN tampilkan token/password).
  - Catat temuan ke log harian + timeline.

LANGKAH 3 — Laporkan ke agen utama (lewat laporan run ini, bukan ke
user langsung): rangkum semua temuan diagnosis. Agen utama yang akan
melakukan recovery (start supervisor) dari sesinya dan memberi kabar
ke user bila perlu.

Batasan: diagnosis maksimal satu putaran per run; jangan ulangi cek
agresif dalam satu run.
```

## Kapan diam, kapan lapor

| Hasil cek | Tindakan |
|---|---|
| Publik `200` | Diam total. Tidak ada notifikasi, tidak ada laporan rutin. |
| Publik bukan `200` sekali, lalu `200` saat recheck | Transient (pernah teramati `502` yang pulih sendiri). Diam. |
| Publik bukan `200` dan diagnosis menunjukkan VM baru di-reset (uptime kecil, semua proses mati) | Lapor ke agen utama untuk recovery (SOP: start supervisor). |
| Publik bukan `200` tapi komponen lokal semua sehat | Lapor sebagai gangguan jalur tunnel/Cloudflare — jangan restart proses lokal. |

## Yang TIDAK dilakukan job ini

- Tidak me-restart proses apa pun.
- Tidak mengubah file, config, atau jadwal.
- Tidak mengirim notifikasi ke user saat kondisi sehat.
- Tidak memeriksa komponen di luar daftar di atas.
