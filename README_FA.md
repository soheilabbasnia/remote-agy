# remote-agy نسخه 2.0.0

پلتفرم همگام‌سازی گیت‌مانند و کنترل از راه دور برای **Antigravity CLI (`agy`)** و پروژه‌ها بین سیستم‌های لوکال و ماشین‌های ابری **Freestyle** (`freestyle.sh`).

## معماری سیستم

- **`packages/core`**: اسکیماهای مشترک Zod، پروتکل WebSocket، رمزنگاری AES-256-GCM، تولیدکننده الگوهای Exclude برای Restic و پارسر ایمن `git status --porcelain -z`.
- **`packages/worker`**: کنترل‌پلین ابری روی Cloudflare Worker و Hibernatable Durable Object (`ControlPlaneDO`) با دیتابیس SQLite، احراز هویت Cloudflare Access، مدیریت استخر چنداکانته R2 و زمان‌بندی Jobها.
- **`packages/agent`**: ابزار یکپارچه خط فرمان (`ragy` / `remote-agy`) و دیمون پس‌زمینه (`ragyd`) با اتصال WebSocket و سوکت محلی (`~/.ragy/daemon.sock`)، همگام‌سازی Git-first، Env Vault رمزنگاری‌شده، سوییچر ایمن اکانت‌های `agy` و آماده‌سازی غیرتعاملی VM.
- **`packages/web`**: داشبورد وب کاملاً مونوکروم (سیاه و سفید خالص) برای استقرار روی Cloudflare Pages.

## شروع سریع

```bash
npm install
npm run build
npm test
```

### راه‌اندازی روی سیستم لوکال

```bash
node packages/agent/dist/cli.js init
ragy pair
ragy daemon start
ragy doctor
```

برای راهنمای گام‌به‌گام استقرار روی Cloudflare فایل [DEPLOY.md](./DEPLOY.md) را مطالعه کنید.
