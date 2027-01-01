# remote-agy (`v0.14.0` — پیش از نسخه ۱)

پلتفرم چندکاربره (Multi-Tenant) همگام‌سازی گیت‌مانند و کنترل از راه دور برای **Antigravity CLI (`agy`)** و پروژه‌های برنامه‌نویسی بین سیستم‌های لوکال (مک، لینوکس و ویندوز/WSL2) و ماشین‌های ابری **Freestyle** (`freestyle.sh`).

> **توجه درباره نسخه‌بندی:** پروژه هنوز به نسخه `1.0.0` نرسیده است و در نسخه **`0.14.0`** قرار دارد. تاریخچه کامل نسخه‌ها از `0.1.0` تا `0.14.0` در [CHANGELOG.md](./CHANGELOG.md) ثبت شده است.

---

## معماری سیستم

| پکیج | وظیفه |
| --- | --- |
| **`packages/core`** | اسکیماهای مشترک Zod، پروتکل WebSocket RPC، رمزنگاری AES-256-GCM، الگوهای Exclude برای Restic و پارسر `git status --porcelain -z`. |
| **`packages/worker`** | کنترل‌پلین ابری روی Cloudflare Worker و Hibernatable Durable Object (`ControlPlaneDO`) با **دیتابیس SQLite ایزوله برای هر کاربر**، احراز هویت PBKDF2-SHA256، پنل ادمین، **API مدیریت VMهای Freestyle**، **تست زنده اتصال Backblaze B2 (AWS SigV4)**، **لاگین تحت وب آنتی‌گرویتی بدون SSH**، وب‌هوک تلگرام و سرو مستقیم فایل‌های وب (`[assets]`). |
| **`packages/agent`** | ابزار خط فرمان (`ragy` / `remote-agy`) و دیمون پس‌زمینه (`ragyd`) با اتصال WSS و سوکت محلی (`~/.ragy/daemon.sock`)، Restic، همگام‌سازی دوطرفه Unison، Git-first با Auto-Rebase، Env Vault رمزنگاری‌شده، پل دوطرفه IDE ↔ CLI، همگام‌سازی پکیج‌های VM (`ragy pkg`) و گیرنده تلگرام (`~/TelContent`). |
| **`packages/web`** | داشبورد مونوکروم React + Vite + Tailwind شامل صفحه ورود، **پنل ادمین**، **ویزارد ۴ مرحله‌ای راه‌اندازی**، Overview، Projects، VMs & Accounts (`AgyAccountConnector`)، Telegram، Env Vault و Live Console. |

---

## ۱. راهنمای کامل نصب (مک، لینوکس و ویندوز)

> **نکته مهم:** برای استفاده از سیستم نیازی به نصب **Antigravity (`agy`)** یا وارد کردن کلید **Freestyle API Key** روی لپ‌تاپ/سیستم خود ندارید. `agy` به‌صورت خودکار روی VM نصب می‌شود و کلید Freestyle فقط در Secretهای کلودفلر سرور نگهداری می‌شود.

### پیش‌نیازها

- **Node.js نسخه ۲۰ به بالا** (`node -v`)
- **Git**
- **Restic** و **GitHub CLI (`gh`)** — در مک به‌صورت خودکار با Homebrew نصب می‌شوند؛ در لینوکس/WSL2 با پکیج‌منیجر نصب کنید (`sudo apt install restic gh` در اوبونتو/دبیان، `sudo pacman -S restic github-cli` در آرچ، `sudo dnf install restic gh` در فدورا).

### الف) مک (macOS) و لینوکس (Linux) — نصب با یک دستور

```bash
git clone <YOUR_REPO_URL> remote-agy
cd remote-agy
./install.sh
```

مراحل انجام‌شده توسط `install.sh`:
1. بررسی نسخه **Node.js >= 20** (در مک در صورت نبودن، نصب از طریق Homebrew را پیشنهاد می‌دهد).
2. نصب خودکار `restic` و `gh` روی مک با Homebrew.
3. اجرای `npm install` و `npm run build`.
4. لینک کردن سراسری `ragy` / `remote-agy` با `npm link --workspace=@remote-agy/agent` (با fallback روی `/opt/homebrew/bin`، `/usr/local/bin` یا `~/.local/bin`) تا دستور `ragy` در همان لحظه در ترمینال کار کند.
5. انتخاب حالت نصب:
   - **`./install.sh --full` (پیش‌فرض — راه‌اندازی کامل سرور):** لاگین Cloudflare OAuth، ساخت و دیپلوی Worker + پنل وب، تولید کلیدهای رمزنگاری، Pair کردن سیستم، اجرای سرویس `ragyd` (`launchd` در مک / `systemd --user` در لینوکس) و باز کردن خودکار آدرس پنل در مرورگر.
   - **`./install.sh --join` (اتصال سیستم جدید به پنل موجود):** دریافت Worker URL و Vault Master Key، نصب Unison v2.53.7، نمایش کد ۶ رقمی Pairing و اجرای دیمون.
6. اجرای `ragy doctor` و باز کردن لینک پنل در مرورگر.

### ب) ویندوز (Windows)

در ویندوز **سه** روش دارید:

1. **اسکریپت بومی PowerShell (`install.ps1`):**
   ```powershell
   git clone <YOUR_REPO_URL> remote-agy
   cd remote-agy
   .\install.ps1          # حالت تعاملی
   .\install.ps1 -Full    # دیپلوی کامل روی کلودفلر
   .\install.ps1 -Join    # اتصال به پنل موجود
   ```
   پس از بررسی Node.js >= 20، پکیج‌ها را نصب و بیلد می‌کند، `ragy` را به‌صورت global لینک می‌کند، `ragy doctor` را اجرا می‌کند و لینک پنل را در مرورگر باز می‌کند.

2. **WSL2 (پیشنهادی برای همگام‌سازی کامل با دیمون پس‌زمینه):**
   ```powershell
   wsl --install -d Ubuntu
   ```
   سپس داخل ترمینال Ubuntu (WSL2):
   ```bash
   sudo apt update && sudo apt install -y git curl restic gh
   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
   sudo apt install -y nodejs
   git clone <YOUR_REPO_URL> remote-agy
   cd remote-agy
   ./install.sh
   ```
   برای سرعت بیشتر، پروژه‌هایتان را داخل فایل‌سیستم لینوکس (`~/Projects`) نگه دارید.

3. **فقط از طریق مرورگر (بدون نصب هیچ ابزاری):**
   اگر Worker قبلاً دیپلوی شده است، فقط آدرس پنل را در مرورگر باز کنید و تمام مراحل ساخت VM، اتصال بک‌بلیز، لاگین آنتی‌گرویتی و مدیریت تلگرام را آنلاین انجام دهید.

---

## ۲. اولین ورود و پنل ادمین (ایزوله‌سازی چندکاربره)

در نسخه `0.14.0` هر کاربر فضای کاملاً جداگانه (VM، پروژه‌ها، باکت Backblaze، `.env`ها و تلگرام اختصاصی) درون یک **Durable Object** مستقل دارد:

1. آدرس پنل را باز کنید و با نام کاربری و رمز ادمین (`ADMIN_USERNAME` / `ADMIN_PASSWORD` در Secretهای کلودفلر؛ پیش‌فرض نام کاربری `admin`) وارد شوید.
2. **پنل ادمین** فقط برای مدیریت کاربران است و از VMها و فایل‌های کاربران جدا شده است:
   - ساخت اکانت جدید (`user` با سهمیه `1 VM` یا `admin`).
   - یادداشت فوری نام کاربری و رمز تصادفی (فقط یک‌بار نمایش داده می‌شود).
   - ریست رمز عبور یا حذف کاربر.
3. **پیشنهاد:** برای استفاده روزانه خودتان یک اکانت `user` جدا بسازید، از ادمین خارج شوید و با آن اکانت وارد شوید تا **ویزارد ۴ مرحله‌ای راه‌اندازی** نمایش داده شود.

---

## ۳. راهنمای کامل سایت Backblaze B2 (فضای بکاپ خصوصی)

تمام بکاپ‌های رمزنگاری‌شده Restic (کدها، وضعیت `~/.gemini` و لیست پکیج‌های VM) در باکت شخصی شما روی **Backblaze B2** ذخیره می‌شوند.

### مراحل ساخت باکت و کلید در سایت `backblaze.com`

1. در سایت [Backblaze B2](https://www.backblaze.com/cloud-storage) ثبت‌نام یا وارد شوید.
2. از منوی **Buckets** روی **Create a Bucket** کلیک کنید:
   - **Bucket Unique Name:** یک نام یکتا وارد کنید (مثلاً `my-ragy-backup`).
   - **Files in Bucket are:** حتماً روی **Private** بگذارید.
   - **Create a Bucket** را بزنید.
3. روی کارت باکت ساخته‌شده، مقدار **Endpoint** را کپی کنید (مثلاً `s3.us-east-005.backblazeb2.com` یا `s3.us-west-004.backblazeb2.com`).
4. از منوی **Application Keys** روی **Add a New Application Key** کلیک کنید:
   - **Name of Key:** مثلاً `ragy-backup-key`
   - **Allow access to Bucket(s):** فقط باکت ساخته‌شده (`my-ragy-backup`) را انتخاب کنید.
   - **Type of Access:** حتماً **Read and Write** باشد.
   - روی **Create New Key** کلیک کنید.
5. **بلافاصله کپی کنید** (رمز فقط یک‌بار نمایش داده می‌شود):
   - `keyID` ← در فیلد **Access Key ID (keyID)** وارد کنید.
   - `applicationKey` ← در فیلد **Secret Key (applicationKey)** وارد کنید.

### اتصال و بررسی زنده (Live Verification) در ویزارد

در **ویزارد راه‌اندازی → مرحله ۲ (Backblaze)**:
- فیلدهای **Label**، **Bucket Name**، **S3 Endpoint**، **Access Key ID (`keyID`)** و **Secret Key (`applicationKey`)** را وارد کنید (اگر `https://` ننویسید، خودکار اضافه می‌شود).
- با زدن **Verify & Continue**، سرور یک درخواست امضاشده **AWS Signature V4** (`POST /api/storage/verify`) مستقیم به Backblaze می‌فرستد تا از صحت دسترسی مطمئن شود:
  - خطای **`403`**: کلید `keyID`/`applicationKey` را بررسی کنید و مطمئن شوید دسترسی **Read and Write** روی همان باکت فعال است.
  - خطای **`404`**: نام باکت و **S3 Endpoint** (منطقه/Region باکت) را دوباره چک کنید.

---

## ۴. راهنمای کامل لاگین آنتی‌گرویتی (`agy`) بدون SSH و ترمینال

دیگر نیازی به اتصال SSH، دستور `tmux` یا نصب `agy` روی لپ‌تاپ نیست. تمام مراحل لاگین گوگل مستقیم از داخل پنل وب انجام می‌شود.

### روش اول — لاگین تحت وب از داخل پنل (پیشنهادی)

در **ویزارد راه‌اندازی → مرحله ۳ (Account)** و همچنین در بخش **VMs & Accounts** (`AgyAccountConnector`):

1. یک **Account Label** دلخواه وارد کنید (مثلاً `primary`، `work` یا `personal`) تا بعداً بتوانید بین چند اکانت جابه‌جا شوید.
2. روی **Connect Antigravity Account** کلیک کنید.
   - Worker یک اسکریپت کمکی روی VM شما اجرا می‌کند (`POST /api/vms/managed/:slug/agy-login/start`). اگر `agy` هنوز روی VM نصب نباشد، به‌صورت خودکار نصب می‌شود.
3. روی **1. Open Google Sign-In** کلیک کنید (یا با **Copy Link** لینک را در مرورگر/پروفایل دیگر باز کنید).
4. با اکانت گوگل خود وارد شوید و **کد تأیید (Authorization Code)** را کپی کنید.
5. کد را در کادر **2. Paste the authorization code from Google** قرار دهید و روی **Verify & Connect** بزنید.
   - Worker کد را روی VM تأیید می‌کند (`POST /api/vms/managed/:slug/agy-login/submit`)، سشن قدیمی `agy` را می‌بندد، اکانت را با لیبل شما ذخیره (`ragy account save`) و فعال (`ragy account switch`) می‌کند.
6. برای اضافه کردن اکانت‌های بیشتر، روی **+ Add Another Account** کلیک کنید و با لیبل جدید تکرار کنید.

### روش دوم — مدیریت اکانت از طریق CLI

```bash
ragy account list
ragy account add work       # لاگین تعاملی و ذخیره با نام work
ragy account save primary   # ذخیره سشن فعال فعلی
ragy account switch work    # سوییچ اکانت و ری‌استارت سشن agy
```

> هنگام حذف یک اکانت از داشبورد، یک tombstone در `deleted_agy_accounts` ثبت و به تمام ایجنت‌ها اعلام می‌شود (`account:delete`) تا با رفرش صفحه دوباره برنگردد.

---

## ۵. مدیریت VM ابری Freestyle و مهاجرت ۳۰ روزه

- **ساخت VM (مرحله ۱ ویزارد):** از طریق `POST /api/vms/managed/create` با پیشوند ایزوله `u-<userId>-<slug>` و با کلید سروری `FREESTYLE_API_KEY` ساخته می‌شود.
- **حالت مهاجرت (Migration Mode):** سهمیه هر کاربر عادی ۱ VM است؛ با فعال کردن Migration Mode به‌صورت موقت اجازه ساخت VM دوم داده می‌شود و VM قبلی پس از **۲۴ ساعت** خودکار حذف می‌گردد.
- **مهاجرت خودکار ۳۰ روزه:** وقتی کمتر از ۱ روز از عمر VM اصلی باقی بماند، اعلان تأیید حذف (`Delete <oldSlug>` / `Keep Old VM`) نمایش داده می‌شود.
- **همگام‌سازی پکیج‌های سفارشی VM (`ragy pkg`):** پکیج‌های `apt`، پکیج‌های سراسری `npm -g` و اسکریپت `~/.ragy/vm-packages/post-provision.sh` را برای بازیابی خودکار روی VM جدید نگه می‌دارد:
  ```bash
  ragy pkg list
  ragy pkg add <apt-pkg>
  ragy pkg remove <apt-pkg>
  ragy pkg script
  ```

---

## ۶. اتصال (Pair) دستگاه کلاینت

در **ویزارد راه‌اندازی → مرحله ۴ (Client)** یا از ترمینال سیستم خود:

```bash
ragy pair --worker https://your-worker-url.workers.dev
```

1. دستور بالا `workerUrl` را در `~/.ragy/config.json` ذخیره می‌کند و یک **کد ۶ رقمی** نمایش می‌دهد.
2. کد را در پنل وب وارد و تأیید کنید.
3. هویت دستگاه در `~/.ragy/device.json` (`0600`) ذخیره می‌شود و دیمون `ragyd` به‌صورت خودکار ری‌استارت می‌شود.

---

## ۷. ویژگی‌های همگام‌سازی و سرویس‌ها

- **حالت‌های Sync:** `Sync All`، `Server → Client`، `Client → Server` و `Backup Server` (به‌همراه `Push` و `Client Pull` مجزا برای هر پروژه).
- **Git-First با Auto-Rebase:** تشخیص خودکار ریپوزیتوری‌های Git و حل خودکار تداخل هنگام Push (`stash → fetch → rebase → push`).
- **Env Vault رمزنگاری‌شده:** ذخیره و همگام‌سازی AES-256-GCM فایل‌های `.env*`.
- **Unison 2-Way Sync:** همگام‌سازی سریع دوطرفه برای پوشه‌های غیرگیت کنار Restic.
- **پل دوطرفه IDE ↔ CLI آنتی‌گرویتی:** همگام‌سازی امن `conversations/`، `brain/` و `conversation_summaries.db` بین `~/.gemini/antigravity` و `~/.gemini/antigravity-cli` با staging dir، checkpointing دیتابیس SQLite WAL و بازسازی فایل‌های `.pb`.
- **محافظت از پروژه‌های محلی (`preserveWorkspaces`):** از طریق `~/.ragy/config.json` مانع بازنویسی پروژه‌های در حال توسعه می‌شود.
- **گیرنده تلگرام:** در تب **Telegram** توکن ربات و شناسه‌های مجاز را تنظیم کنید تا پیام‌ها و فایل‌ها خودکار داخل `~/TelContent` ذخیره شوند.

---

## ۸. مدیریت سرویس پس‌زمینه (`ragyd`)

- **macOS (`launchd`):** `~/Library/LaunchAgents/com.remote-agy.ragyd.plist`
  - لاگ‌ها: `~/.ragy/logs/ragyd.stdout.log` و `~/.ragy/logs/ragyd.stderr.log`
- **Linux (`systemd --user`):** `~/.config/systemd/user/ragyd.service` (با `loginctl enable-linger`)

```bash
ragy daemon status
ragy daemon restart
ragy daemon stop
ragy daemon install-service
```

---

## ۹. خلاصه دستورات CLI

| دستور | توضیح |
| --- | --- |
| `ragy init [--bootstrap]` | ساخت `~/.ragy/config.json`، نصب پیش‌نیازها و لینک‌ها، و Pair/اجرای دیمون. |
| `ragy setup` | راه‌اندازی و دیپلوی کامل روی کلودفلر برای بار اول. |
| `ragy pair [--worker <url>]` | Pair کردن دستگاه با کد ۶ رقمی و ری‌استارت خودکار `ragyd`. |
| `ragy daemon <start\|stop\|restart\|status\|install-service>` | مدیریت سرویس پس‌زمینه `ragyd`. |
| `ragy sync [-y, --yes] [--non-interactive]` | همگام‌سازی هوشمند دوطرفه. |
| `ragy push` / `ragy pull` | همگام‌سازی یک‌طرفه. |
| `ragy env <list\|diff\|push\|pull> [project]` | مدیریت فایل‌های `.env*` رمزنگاری‌شده. |
| `ragy vm <list\|status\|ssh\|backup\|migrate> [slug]` | مدیریت چرخه عمر VMهای Freestyle. |
| `ragy pkg <list\|add\|remove\|script>` | مدیریت پکیج‌های سفارشی VM برای مهاجرت. |
| `ragy account <list\|save\|add\|switch> [name]` | مدیریت و سوییچ اکانت‌های آنتی‌گرویتی. |
| `ragy storage <list\|stats\|prune>` | بررسی و پاک‌سازی فضای Backblaze B2 / S3. |
| `ragy snapshots <list\|restore> [id]` | مشاهده و بازیابی اسنپ‌شات‌های Restic. |
| `ragy doctor` | بررسی سلامت پیش‌نیازها، دسترسی‌ها و اتصال به Worker. |

برای جزئیات دیپلوی دستی روی کلودفلر، فایل [DEPLOY.md](./DEPLOY.md) را ببینید.
