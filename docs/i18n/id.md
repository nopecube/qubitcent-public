# Qubitcent v0.1 dalam bahasa Indonesia

> Translation pending payment terminology review. [English reference](../../README.md).

[Bahasa lain](README.md) · [Dokumentasi utama dalam bahasa Inggris](../../README.md)

Qubitcent adalah implementasi referensi dalam TypeScript untuk protokol pembayaran dengan dua tanda tangan pascakuantum. Setiap pembayaran memerlukan tanda tangan ML-DSA-65 dan SLH-DSA-SHA2-192s. Keamanan perangkat lunak, penyimpanan kunci, dan kerahasiaan komunikasi perlu dinilai secara terpisah.

[Sampaikan ide Anda tentang Qubitcent di Bitcointalk](https://bitcointalk.org/index.php?topic=5602770.0) dalam bahasa Inggris. Diskusi ini terbuka untuk umum. Jangan unggah informasi pribadi atau laporan keamanan.

## Status jaringan

- **Tersedia sekarang** — jaringan riset lokal dengan empat validator dan saldo simulasi.
- **Sedang disiapkan** — jaringan uji publik yang dapat diamati siapa saja. Berkas genesis uji, titik akses independen, dan kebijakan pengaturan ulang akan diterbitkan sebelum akses dibuka.
- **Ditunda** — jaringan utama. Peluncuran memerlukan operator independen, alokasi awal yang ditandatangani, latihan pemulihan, dan tinjauan eksternal.

Tidak ada penjualan publik. Unit uji tQC tidak bernilai uang. Jangan pernah mengirim dana sungguhan, menggunakan kunci produksi, atau membagikan kunci privat maupun frasa pemulihan untuk ikut menguji.

## Mulai di komputer Anda

Gunakan salinan repositori baru, Node.js 24, dan OpenSSL 3.5. Jalankan perintah berikut dari direktori utama repositori.

```sh
npm ci
npm run check:public-files
npm run typecheck
npm run vectors
npm test
npm run devnet:init
npm run devnet:start
```

Buka terminal kedua di direktori yang sama, jalankan `npm run web:dev`, lalu buka alamat lokal yang ditampilkan. Gunakan `Ctrl+C` di setiap terminal untuk menghentikan layanan. Berkas dalam `devnet/wallets/` berisi kunci uji tanpa enkripsi. Jangan publikasikan atau gunakan kembali kunci tersebut.

## Cara membaca hasil

Sebuah blok menjadi final jika validator yang menandatanganinya mewakili lebih dari dua pertiga total bobot suara. Dengan 64 validator berbobot sama, dibutuhkan 43 suara. Beberapa kunci dapat dikendalikan oleh satu operator.

Dalam dua uji lokal pada satu Mac, masing-masing dengan 64 proses validator, setiap uji mengonfirmasi 32 transaksi uji. Sebanyak 640 catatan blok cocok pada sepuluh ketinggian blok dalam setiap uji. Hasil ini tidak membuktikan independensi operator atau memprediksi kinerja jaringan publik.

## Referensi dalam bahasa Inggris

[Protokol](../../PROTOCOL.md) · [Pengamat hanya baca](../observer.md) · [Keamanan jaringan](../network-security.md) · [Kriteria peluncuran](../genesis-mainnet.md) · [Pelaporan keamanan secara privat](../../SECURITY.md)
