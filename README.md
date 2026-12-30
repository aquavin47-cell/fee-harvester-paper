# Fee Harvester — PAPER bot DLMM

**PAPER / dry-run saja. Tanpa uang, tanpa wallet, tanpa key.**
Meridian live dan bot alert Telegram tidak diubah oleh bot ini.

## Dasar desain

Analisis lessons.json Meridian 25–30 Des 2026, 82 close, mean
+0,732%/trade, profit factor 4,14:

- fee/activeTVL ≥ 0,6%: mean +1,347% (n=51).
  fee/activeTVL 0,3–0,6%: mean −0,565% (n=20).
  Ini gate entry utama.
- Hold 30–120 menit + range efficiency 80+: mean +2,762% (n=13).
  Hold 120+ menit: mean −0,138%.
- activeTVL < $20k + volatilitas 4+: mean +2,477% (n=9).
- Mcap $100k–1m: mean +1,378%. Mcap $1m+: mean −0,289%.
- Ukuran 1,5 SOL mean persen terbaik; ukuran lebih besar tidak
  lebih baik secara persen.
- Dua loss terburuk: hold 156–182 menit di TVL $43–50k,
  harga merosot pelan di dalam range.

## Aturan run (tetap selama run, ubah = run baru)

- Discovery Meteora pool-discovery, DLMM klasik saja, pair
  token/SOL saja, stable/SOL ditolak.
- Entry: fee/activeTVL ≥ 0,6%/30m, activeTVL $3k–20k,
  mcap $100k–1m, volatilitas 30m 3–6, volume30 ≥ $2.000,
  swap30 ≥ 30, mint/freeze authority mati bila terukur,
  bots (Jupiter) ≤ 35% bila terukur. Data fee/TVL/mcap/
  volatilitas/harga/bin-step hilang = tolak.
- Modal paper 4 SOL, posisi 1,5 SOL, maks 2 posisi,
  bid-ask satu sisi SOL di bawah harga, bins_below dari
  volatilitas (clamp 25–69), bin step pool.
- Harga entry/exit dari pool yang sama.
- Fee dicatat dua model: whole-deposit dan terkalibrasi.
  **Verdict memakai fee terkalibrasi 0,30x whole**, dari median faktor fee nyata Meridian 25-30 Des 2026 (n=41 bid_ask, median 0,296; hold>=30 median 0,402). Whole-deposit
  hanya pembanding, karena model itu melebih-lebihkan fee.
- Exit: trailing TP (peak ≥ +5%, turun 1,5% dari peak),
  SL PnL −12%, fee mati (fee/activeTVL < 0,15% dua tick
  beruntun setelah hold ≥ 20 menit), OOR di atas 30 menit,
  review timestop 120 menit (tutup bila PnL ≤ 0 atau
  fee ratio < 0,6%; lanjut hanya bila untung dan fee ≥ 0,6%),
  maks hold 240 menit.
- Re-entry pool sama setelah cooldown 30 menit bila gate
  lolos lagi; close sebelumnya rugi menunggu satu cooldown
  ekstra. Dump ≥ 15%/jam = no-reentry 60 menit.
- Biaya: 0,002 SOL open, 0,002 SOL close, swap sisa token
  0,5%. PnL harga, fee, dan biaya dipisah di setiap close.
- Catatan jujur: trailing TP +5% pada model terkalibrasi
  kemungkinan jarang tercapai; exit yang realistis bekerja
  adalah fee-mati, timestop, dan OOR. Itu disengaja dicatat
  di sini sebelum run, bukan ditemukan sesudahnya.

## Verdict (ditulis sebelum run)

Run dinilai setelah **100 close atau 14 hari**, mana yang
dulu. Lolos bila ketiganya terpenuhi pada model terkalibrasi:

- mean net per trade > 0
- profit factor > 1,2
- pace ≥ 5 close/hari

**Total stop: equity ≤ 3,2 SOL** — entry berhenti dan posisi
ditutup. Parameter tidak di-tune di tengah run; perubahan
aturan berarti run baru dengan sampel reset.

## Jalan

```
node bot.mjs --self-test
node bot.mjs --dry-run
node bot.mjs --tick
node bot.mjs --serve
```

- `--tick`: satu tick lalu keluar, state di
  `state-fee-harvester.json`. Cron tiap 5 menit di VPS.
- `--dry-run`: scan saja, tanpa state, laporkan lolos gate
  dan penolakan terdekat.
- `--serve`: miniapp dashboard port 8793, label PAPER,
  equity, posisi, close terakhir, mean/PF/winrate/pace.
- Semua parameter bisa diubah lewat env `FH_*`
  (lihat `.env.example`), bukan hardcode.
