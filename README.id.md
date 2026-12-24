# EmDash Publisher

[English](README.md) · [Bahasa Indonesia](README.id.md)

Landing page: https://orlinkzz.github.io/emdash-publisher/id.html

Plugin EmDash (sandboxed) yang menghubungkan aplikasi penerbit Anda
ke situs EmDash Anda dengan **token terbatas yang bisa dicabut** — bukan personal
access token yang aksesnya luas.

Setiap token yang Anda buat di halaman admin **Publisher** hanya bisa:

- menulis ke koleksi yang Anda pilih (mis. hanya `posts`),
- membuat draft saja, atau publish langsung — sesuai pilihan Anda,
- upload gambar unggulan, atau tidak sama sekali,
- berlaku sampai tanggal kedaluwarsa yang Anda tentukan (opsional).

Token ditampilkan **sekali** saat dibuat; yang disimpan hanya hash SHA-256-nya.
Token bisa dicabut kapan saja dan aplikasi klien langsung kehilangan akses.
Di halaman admin, endpoint base dan token baru masing-masing tampil sebagai
satu kolom — klik kolomnya, pilih semua, lalu salin.

Pemetaan field (judul / isi / ringkasan / gambar unggulan / slug) terdeteksi
otomatis dari skema koleksi Anda dan bisa diubah per koleksi di halaman admin.
Koleksi baru muncul otomatis — tidak ada yang terkunci. Isi artikel dari
aplikasi klien (teks biasa / Markdown sederhana) diubah menjadi Portable Text bila
field isi Anda bertipe Portable Text. Publish bersifat idempotent (kirim ulang
tidak membuat duplikat), dibatasi 60 permintaan/menit per token, dan tercatat
di log aktivitas halaman admin.

Cara pasang: lihat [docs/INSTALL.md](docs/INSTALL.md) (bahasa Inggris).

## Submit ke registry plugin EmDash, langkah demi langkah

Panduan lengkap: [docs/REGISTRY.md](docs/REGISTRY.md) (bahasa Inggris). Ringkasnya:

1. Buat akun Atmosphere (atproto) untuk publisher, idealnya handle
   `senimankode.com` yang terverifikasi DNS. Catat DID-nya (`did:plc:…`).
2. Di `emdash-plugin.jsonc`, ganti placeholder `publisher` dengan DID atau
   handle asli.
3. Repo GitHub ini tetap public — listing registry menaut ke repo ini.
4. Naikkan `version` di `package.json` untuk rilis.
5. Validasi lokal: `bun install && bun run validate && bun run typecheck && bun test && bun run bundle`.
6. Login: `bun run login -- <handle>`.
7. Publish: `bun run publish`.
8. Pantau pemeriksaan: `bunx emdash-plugin info <handle> emdash-publisher --version 0.1.2 --watch`.
9. Jawab pertanyaan manual review bila ada, terutama model token terbatasnya.
10. Setelah disetujui, umumkan di Discord EmDash bagian plugin showcase.
11. Rilis berikutnya: jalankan `bun run release:setup` sekali, lalu rilis
    lewat tag `emdash-publisher@<versi>`.

Dokumentasi API dan pengembangan ada di [README bahasa Inggris](README.md).

## Lisensi

MIT © SenimanKode. Kontak keamanan: support@senimankode.com.
