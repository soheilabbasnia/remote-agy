# قوانین پروژه ragy (remote-agy)

بعد از هر تغییر در `packages/agent` یا `packages/core`:
1. حتماً `npm run build` و `npm test` را اجرا کن.
2. سرویس لوکال را با `ragy daemon restart` ری‌استارت کن.
3. برای آپدیت سرور، `ragy vm provision` (بدون `--force`) اجرا کن تا باندل جدید روی VM آپلود شود.
4. تا وقتی تغییری در `packages/worker` یا `packages/web` ندادی، دیپلوی کلودفلر انجام نده.
