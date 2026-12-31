# remote-agy

پلتفرم همگام‌سازی گیت‌مانند و کنترل از راه دور برای **Antigravity CLI (`agy`)** و پروژه‌ها بین سیستم‌های لوکال (macOS و Linux) و ماشین‌های ابری **Freestyle** (`freestyle.sh`).

## معماری سیستم

- **`packages/core`**: اسکیماهای مشترک Zod، پروتکل WebSocket، رمزنگاری AES-256-GCM، تولیدکننده الگوهای Exclude برای Restic و پارسر ایمن `git status --porcelain -z`.
- **`packages/worker`**: کنترل‌پلین ابری روی Cloudflare Worker و Hibernatable Durable Object (`ControlPlaneDO`) با دیتابیس SQLite، احراز هویت، مدیریت استخر چنداکانته R2 و زمان‌بندی Jobها.
- **`packages/agent`**: ابزار یکپارچه خط فرمان (`ragy` / `remote-agy`) و دیمون پس‌زمینه (`ragyd`) با اتصال WebSocket و سوکت محلی (`~/.ragy/daemon.sock`)، همگام‌سازی Git-first، Env Vault رمزنگاری‌شده، سوییچر ایمن اکانت‌های `agy` و آماده‌سازی غیرتعاملی VM.
- **`packages/web`**: داشبورد وب کاملاً مونوکروم (سیاه و سفید خالص) که توسط Worker سرو می‌شود.

---

## راهنمای نصب (مک و لینوکس)

### پیش‌نیازها

- **Node.js نسخه ۲۰ به بالا** (`node -v`)
- **Git**
- **در مک (macOS)**: نصب بودن [Homebrew](https://brew.sh) پیشنهاد می‌شود (نصاب به‌صورت خودکار ابزارهای `restic`، `gh` و در صورت نیاز `node` را نصب می‌کند).

### روش اول: نصب خودکار با یک دستور (پیشنهادی)

```bash
git clone <YOUR_REPO_URL> remote-agy
cd remote-agy
./install.sh
```

این اسکریپت به‌صورت خودکار و تعاملی:
1. نسخه **Node.js >= 20** را بررسی می‌کند (و روی مک در صورت نبودن، نصب از طریق Homebrew را پیشنهاد می‌دهد).
2. ابزارهای مورد نیاز مک (`restic` و `gh`) را با Homebrew نصب می‌کند.
3. دستورات `npm install` و `npm run build` را اجرا می‌کند.
4. مسیر `~/.local/bin` را به `~/.zshrc` (یا `~/.bashrc`) اضافه می‌کند تا دستور `ragy` در همه ترمینال‌ها کار کند.
5. از شما می‌پرسد کدام حالت را می‌خواهید:
   - **راه‌اندازی کامل (`./install.sh --full` - پیش‌فرض)** — *بدون نیاز به وارد کردن کلید دستی:*
     - صفحه **لاگین Cloudflare** را در مرورگر باز می‌کند و توکن را خودکار می‌گیرد.
     - تمام کلیدهای رمزنگاری و پسورد ادمین را خودکار می‌سازد (`~/.ragy/config.json`).
     - باکت **R2** را می‌سازد، **Worker و پنل وب** را بیلد و دیپلوی می‌کند، مک را خودکار Pair می‌کند، سرویس پس‌زمینه (**LaunchAgent** در مک) را بالا می‌آورد و **لینک پنل** را به شما می‌دهد و در مرورگر باز می‌کند.
   - **اتصال به پنل موجود (`./install.sh --join`)** — *برای اضافه کردن سیستم دوم به پنل قبلی:*
     - آدرس **Worker URL** و **Vault Master Key** (کلید رمزنگاری AES-256-GCM فایل‌های `.env` و بکاپ‌های Restic سمت کلاینت) را می‌پرسد، کد ۶ رقمی Pair می‌دهد و دیمون را اجرا می‌کند.
6. در پایان `ragy doctor` را اجرا می‌کند تا از سلامت کامل سیستم مطمئن شوید.

پس از پایان نصب، ترمینال را رفرش کنید:

```bash
source ~/.zshrc   # یا یک ترمینال جدید باز کنید
ragy doctor
ragy daemon status
```

---

### روش دوم: نصب دستی گام‌به‌گام

1. **نصب پیش‌نیازها و بیلد پروژه:**
   ```bash
   # در مک (پیشنهادی):
   brew install node restic gh

   npm install
   npm run build
   ```

2. **تنظیم، جفت‌سازی (Pair) و اجرای دیمون (برای اتصال به سرور موجود):**
   ```bash
   node packages/agent/dist/cli.js init --bootstrap
   ```
   *(برای دیپلوی اولیه کامل روی Cloudflare از دستور `node packages/agent/dist/cli.js setup` استفاده کنید.)*

3. **اضافه کردن `~/.local/bin` به `PATH` در مک (zsh):**
   ```bash
   echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc
   source ~/.zshrc
   ```

4. **بررسی نهایی سلامت سیستم:**
   ```bash
   ragy doctor
   ragy daemon status
   ```

---

## مدیریت سرویس پس‌زمینه (`ragyd`)

دیمون `ragyd` به‌صورت خودکار با روشن شدن سیستم اجرا می‌شود:
- **در macOS (`launchd`)**: `~/Library/LaunchAgents/com.remote-agy.ragyd.plist`
  - فایل لاگ‌ها: `~/.ragy/logs/ragyd.stdout.log` و `~/.ragy/logs/ragyd.stderr.log`
- **در Linux (`systemd --user`)**: `~/.config/systemd/user/ragyd.service`

دستورات کاربردی:

```bash
ragy daemon status           # بررسی وضعیت اتصال و سرویس
ragy daemon restart          # ری‌استارت دیمون
ragy daemon stop             # توقف دیمون
ragy daemon install-service  # نصب مجدد سرویس launchd (مک) یا systemd (لینوکس)
```

برای جزئیات بیشتر درباره دیپلوی دستی Cloudflare فایل [DEPLOY.md](./DEPLOY.md) را ببینید.
