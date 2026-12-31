# remote-agy

پلتفرم همگام‌سازی گیت‌مانند و کنترل از راه دور برای **Antigravity CLI (`agy`)** و پروژه‌ها بین سیستم‌های لوکال (macOS و Linux) و ماشین‌های ابری **Freestyle** (`freestyle.sh`).

## معماری سیستم

- **`packages/core`**: اسکیماهای مشترک Zod، پروتکل WebSocket، رمزنگاری AES-256-GCM، تولیدکننده الگوهای Exclude برای Restic و پارسر ایمن `git status --porcelain -z`.
- **`packages/worker`**: کنترل‌پلین ابری روی Cloudflare Worker و Hibernatable Durable Object (`ControlPlaneDO`) با دیتابیس SQLite، احراز هویت، مدیریت استخر چنداکانته R2 و زمان‌بندی Jobها.
- **`packages/agent`**: ابزار یکپارچه خط فرمان (`ragy` / `remote-agy`) و دیمون پس‌زمینه (`ragyd`) با اتصال WebSocket و سوکت محلی (`~/.ragy/daemon.sock`)، همگام‌سازی Git-first، Env Vault رمزنگاری‌شده، سوییچر ایمن اکانت‌های `agy` و آماده‌سازی غیرتعاملی VM.
- **`packages/web`**: داشبورد وب کاملاً مونوکروم (سیاه و سفید خالص) که توسط Worker سرو می‌شود.

---

## راهنمای نصب (مک، لینوکس و ویندوز)

> **نکته مهم:** برای استفاده از `remote-agy` نیازی به نصب **Antigravity (`agy`)** روی لپ‌تاپ/کلاینت خود ندارید. `agy` به‌صورت خودکار روی سرور ابری (VM) نصب و مدیریت می‌شود و کلاینت فقط در صورت نیاز به همگام‌سازی لوکال یا پروویژن کردن VM از CLI به `ragy` نیاز دارد. همچنین می‌توانید از همان ابتدا همه‌چیز را مستقیم از طریق **داشبورد وب** مدیریت کنید.

### پیش‌نیازها

- **Node.js نسخه ۲۰ به بالا** (`node -v`)
- **Git**
- **Restic** و **GitHub CLI (`gh`)** (در مک از طریق Homebrew خودکار نصب می‌شوند؛ در لینوکس/WSL2 از طریق پکیج‌منیجر نصب کنید)

### ۱. مک (macOS) و لینوکس (Linux) — نصب خودکار با یک دستور

```bash
git clone <YOUR_REPO_URL> remote-agy
cd remote-agy
./install.sh
```

این اسکریپت روی هر دو سیستم‌عامل **macOS** و **Linux** به‌صورت تعاملی:
1. نسخه **Node.js >= 20** را بررسی می‌کند (و روی مک در صورت نبودن، نصب از طریق Homebrew را پیشنهاد می‌دهد).
2. در **مک** ابزارهای `restic` و `gh` را در صورت نیاز با Homebrew نصب می‌کند. در **لینوکس** پیش از اجرا در صورت نیاز آن‌ها را نصب کنید (مثلاً در اوبونتو/دبیان: `sudo apt install restic gh`، در آرچ: `sudo pacman -S restic github-cli`، در فدورا: `sudo dnf install restic gh`).
3. دستورات `npm install` و `npm run build` را اجرا می‌کند.
4. مسیر `~/.local/bin` را به `~/.zshrc` (مک/zsh) یا `~/.bashrc` (لینوکس/bash) اضافه می‌کند تا دستور `ragy` در همه ترمینال‌ها کار کند.
5. از شما می‌پرسد کدام حالت را می‌خواهید:
   - **راه‌اندازی کامل (`./install.sh --full` - پیش‌فرض)** — *بدون نیاز به وارد کردن کلید دستی:*
     - صفحه **لاگین Cloudflare** را در مرورگر باز می‌کند و توکن را خودکار می‌گیرد.
     - تمام کلیدهای رمزنگاری و پسورد ادمین را خودکار می‌سازد (`~/.ragy/config.json`).
     - باکت **R2** را می‌سازد، **Worker و پنل وب** را بیلد و دیپلوی می‌کند، سیستم را خودکار Pair می‌کند، سرویس پس‌زمینه (**LaunchAgent** در مک یا **`systemd --user`** در لینوکس) را بالا می‌آورد و **لینک پنل** را در مرورگر باز می‌کند.
   - **اتصال به پنل موجود (`./install.sh --join`)** — *برای اضافه کردن سیستم دوم به پنل قبلی:*
     - آدرس **Worker URL** و **Vault Master Key** (کلید رمزنگاری AES-256-GCM فایل‌های `.env` و بکاپ‌های Restic سمت کلاینت) را می‌پرسد، ابزارهای **Unison v2.53.7** و **Freestyle CLI** را نصب می‌کند، کد ۶ رقمی Pair می‌دهد و دیمون را اجرا می‌کند.
6. در پایان `ragy doctor` را اجرا می‌کند تا از سلامت کامل سیستم مطمئن شوید.

پس از پایان نصب، ترمینال را رفرش کنید:

```bash
# در مک (zsh) / لینوکس (bash):
source ~/.zshrc   # یا: source ~/.bashrc
ragy doctor
ragy daemon status
```

---

### ۲. ویندوز (Windows)

دیمون `ragyd` از سرویس‌های پس‌زمینه POSIX (`systemd`/`launchd`) و سوکت یونیکس (`~/.ragy/daemon.sock`) استفاده می‌کند؛ بنابراین در ویندوز دو روش دارید:

- **روش اول — WSL2 (پیشنهادی برای همگام‌سازی کامل بین ویندوز و سرور):**
  1. در PowerShell با دسترسی Administrator، توزیع اوبونتو را روی WSL2 نصب کنید (اگر از قبل دارید این مرحله را رد کنید):
     ```powershell
     wsl --install -d Ubuntu
     ```
  2. ترمینال **Ubuntu (WSL2)** را باز کنید، پیش‌نیازها (`git`، `restic`، `gh` و `Node.js 20+`) را نصب کنید و اسکریپت لینوکس را اجرا کنید:
     ```bash
     sudo apt update && sudo apt install -y git curl restic gh
     curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
     sudo apt install -y nodejs

     git clone <YOUR_REPO_URL> remote-agy
     cd remote-agy
     ./install.sh
     ```
  3. برای بهترین سرعت در Git، Restic و Unison، پروژه‌های خود را داخل فایل‌سیستم لینوکس (مثلاً `~/Projects`) نگه دارید.

- **روش دوم — فقط از طریق سرور (بدون نیاز به نصب روی ویندوز):**
  اگر Worker و VM ابری شما از قبل آماده هستند، نیازی به نصب هیچ ابزاری روی ویندوز ندارید؛ کافی است آدرس **داشبورد وب** را در مرورگر ویندوز باز کنید و VMها، اکانت‌های آنتی‌گرویتی، تلگرام و بکاپ‌ها را مستقیم از روی سرور مدیریت کنید.

---

### ۳. نصب دستی گام‌به‌گام (مک / لینوکس / WSL2)

1. **نصب پیش‌نیازها و بیلد پروژه:**
   ```bash
   # در مک (Homebrew):
   brew install node restic gh

   # در اوبونتو / دبیان (لینوکس و WSL2):
   # sudo apt update && sudo apt install -y git restic gh

   npm install
   npm run build
   ```

2. **تنظیم، جفت‌سازی (Pair) و اجرای دیمون (برای اتصال به سرور موجود):**
   ```bash
   node packages/agent/dist/cli.js init --bootstrap
   ```
   *(برای دیپلوی اولیه کامل روی Cloudflare از دستور `node packages/agent/dist/cli.js setup` استفاده کنید.)*

3. **اضافه کردن `~/.local/bin` به `PATH`:**
   ```bash
   # در مک (zsh):
   echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc

   # در لینوکس و WSL2 (bash):
   echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc && source ~/.bashrc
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
