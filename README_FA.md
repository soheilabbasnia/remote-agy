# freestyle-agy-sync

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Linux](https://img.shields.io/badge/Platform-Linux-1793D1.svg?logo=linux&logoColor=white)](#)
[![Sync: rclone](https://img.shields.io/badge/Sync-rclone%20%2F%20Google%20Drive-3776AB.svg)](#)
[![VM: Freestyle](https://img.shields.io/badge/VM-Freestyle.sh-000000.svg)](#)

[English](README.md) | فارسی

ابزار خودکار برای انتقال، بکاپ دوره‌ای روی گوگل درایو و بازیابی سریع محیط **Antigravity CLI (`agy`)** و پروژه‌های شما روی سرورهای ابری **Freestyle** (`freestyle.sh`).

با این ابزار می‌توانید `agy --remote-control` را روی سرور ابری اجرا کنید تا مصرف اینترنت شخصی به حداقل برسد و همزمان تمام گفتگوها، تنظیمات، اسکیل‌ها (`~/.gemini`) و پروژه‌هایتان همیشه روی گوگل درایو بکاپ داشته باشند.

---

## معماری سیستم

```text
  لپ‌تاپ  ────(۱. init و push)────▶  گوگل درایو  ────(۲. provision)────▶  سرور Freestyle
    ▲                                     ▲                                      │
    │                                     │                                      │
    └──────────(۴. pull)──────────────────┴──────────(۳. cron هر ۳۰/۶۰ دقیقه)────┘
```

1. **لپ‌تاپ ← گوگل درایو (`./agy-sync push`)**: ارسال `~/.gemini`، پروژه‌های انتخاب‌شده و (در صورت تمایل) تنظیمات/کلیدهای گیت بدون پوشه‌های سنگین مثل `node_modules/` و `.venv/`.
2. **گوگل درایو ← سرور Freestyle (`./agy-sync provision`)**: ساخت یا اتصال به VM، نصب خودکار `git`، `tmux`، `rclone`، `gh` و `agy`، بازیابی فایل‌ها مستقیم از گوگل درایو با اینترنت سرور، ساخت `symlink` مسیر خانه برای حفظ مسیرهای قبلی، تنظیم احراز هویت گیت (برای ریپازیتوری‌های Private)، تنظیم بکاپ خودکار `cron` و اجرای `agy --remote-control` داخل `tmux`.
3. **سرور ← گوگل درایو (بکاپ خودکار)**: اجرای خودکار بکاپ افزایشی هر ۳۰ یا ۶۰ دقیقه تا در زمان انقضای ۳۰ روزه VMهای رایگان Freestyle هیچ اطلاعاتی از دست نرود.
4. **گوگل درایو ← لپ‌تاپ (`./agy-sync pull`)**: همگام‌سازی تغییرات از گوگل درایو به لپ‌تاپ با پیش‌نمایش `--dry-run` و تایید کاربر.

---

## شروع سریع

### ۱. کلون پروژه
```bash
git clone https://github.com/soheilabbasnia/freestyle-agy-sync.git
cd freestyle-agy-sync
chmod +x agy-sync scripts/*.sh scripts/vm/*.sh
```

### ۲. راه‌اندازی اولیه روی لپ‌تاپ
```bash
./agy-sync init
```
این ویزارد به‌صورت خودکار `rclone` را (در صورت نبودن) نصب می‌کند، اتصال به گوگل درایو را می‌گیرد، فایل `.env` را می‌سازد و لیست پوشه‌های `~/Projects` را برای انتخاب نمایش می‌دهد.

### ۳. ارسال اولیه به گوگل درایو
```bash
./agy-sync push
```

### ۴. ساخت و آماده‌سازی سرور Freestyle
```bash
./agy-sync provision
```
اگر اولین بار است که `agy` روی VM اجرا می‌شود و نیاز به لاگین OAuth دارد، با `./agy-sync ssh` وارد سرور شوید و یک بار `agy` را اجرا کنید، سپس در مرورگر به **[antigravity.google](https://antigravity.google)** متصل شوید.

---

## دستورات

| دستور | توضیح |
| :--- | :--- |
| `./agy-sync init` | نصب پیش‌نیازها، اتصال گوگل درایو، ساخت `.env` و انتخاب پروژه‌ها |
| `./agy-sync push [--dry-run]` | ارسال `~/.gemini` و پروژه‌های انتخابی از لپ‌تاپ به گوگل درایو |
| `./agy-sync provision` | ساخت/تنظیم VM، بازیابی از درایو، تنظیم گیت، `cron` و اجرای `agy` در `tmux` |
| `./agy-sync pull [--dry-run]` | دریافت تغییرات از گوگل درایو به لپ‌تاپ (همراه با پیش‌نمایش و تایید) |
| `./agy-sync backup-vm` | اجرای فوری بکاپ روی VM به سمت گوگل درایو |
| `./agy-sync status` | بررسی وضعیت `tmux`، `cron` و آخرین لاگ بکاپ روی سرور |
| `./agy-sync ssh` | اتصال SSH مستقیم به سرور Freestyle |

---

## مجوز

منتشر شده تحت مجوز MIT — فایل [LICENSE](LICENSE).
