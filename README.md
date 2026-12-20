# 宝宝护理日历 PWA

Standalone offline-first baby-care calendar extracted as a self-contained React/Vite PWA. It records baby profiles, feeding, sleep, diaper, medicine, and notes, with local reminders when notification permission is granted.

## Development

```sh
npm ci
npm test -- --run
npm run build
```

For shared LAN data, `npm run dev` starts both the dependency-free Node data server and Vite:

```sh
npm run dev
```

The data server listens on `127.0.0.1:8787` by default and stores the validated snapshot atomically in the ignored file `data/baby-care.json`. Vite proxies same-origin `/api/baby-care` to it, so devices opening `http://<电脑局域网IP>:5173/` over the same LAN share the same state; in this default setup, only Vite's port `5173` needs LAN firewall access. Keep the data server loopback-bound unless direct API exposure is intentional; set `BABY_CARE_DATA_HOST=0.0.0.0` only for that case, and then expose/firewall port `8787` separately. If the API is unavailable, the app visibly falls back to IndexedDB (or memory when IndexedDB is unavailable). The production bundle is emitted to `dist/`; the service worker caches the app shell for offline reopening.

On Windows, allow LAN access to the Vite port from an **Administrator PowerShell** (the application must not change firewall policy itself):

```powershell
New-NetFirewallRule -DisplayName "Baby Care Vite 5173 LAN" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 5173 -RemoteAddress 192.168.10.0/24 -Profile Any
```

Reminders are best-effort window timers while the app is open and visible. They are not guaranteed background notifications: timers may be delayed or stopped when the tab is backgrounded, the app is suspended, or the browser is closed, and notification permission or browser support may be unavailable.

## 多设备同步 / Multi-device sync

When the shared data service is in use, the app refreshes from the server every 15 seconds while visible and immediately when it returns to the foreground, so changes made on another device appear without reloading. Writes carry the revision they are based on (`X-Baby-Care-Base-Revision`); if another device saved first, the server replies `409` and the app reloads and reapplies the change on top of the fresh snapshot instead of overwriting it. Older clients that send no base revision keep last-writer-wins behavior.

## 批量复制护理安排 / Batch-copy care schedules

展开“复制护理安排”，选择来源日期以及目标起始、结束日期后提交。来源日期中未删除的护理事项会复制到每个有效目标日期；来源日期本身会跳过。目标日期已有的护理安排会保留，不会被覆盖（也不会阻止新增复制项）。来源事项的提醒会一并复制，并重置为未发送状态。

## Render + Cloudflare D1 deployment

The checked-in `render.yaml` defines a free Render Docker web service. It serves the built PWA and its same-origin API from one fixed `https://<service>.onrender.com` URL. Production **requires only the D1 credentials**; startup fails instead of silently storing data on Render's ephemeral disk. D1 credentials remain server-side and are never included in the browser bundle. The app uses one D1 row containing the complete snapshot; D1 mode accepts requests up to 1.9 MB to stay below Cloudflare's 2 MB row limit.

1. In Cloudflare, create a D1 database and an API token with the minimum D1 edit permission for that account. Copy the account ID, database ID, and token.
2. Push this repository, then create a Render Blueprint from it. In the service environment, fill `D1_ACCOUNT_ID`, `D1_DATABASE_ID`, and `D1_API_TOKEN`. The app creates its singleton table on first startup. Never put these values in Vite variables or commit them.
3. **Access requires an account.** Register on first visit; each account's data is isolated, passwords are stored as salted scrypt hashes, and sessions use an HttpOnly cookie (30 days). Data created before accounts existed is adopted by the first account that registers, so register promptly after upgrading. One account can hold multiple babies with an in-app switcher.
4. Before using the new site, migrate the local server snapshot if it exists: set `BABY_CARE_MIGRATION_URL` to the Render URL and run `npm run migrate:render`. The command reads `data/baby-care.json`, validates it on the server, and imports only if D1 is still empty. It refuses to overwrite an existing remote snapshot and never deletes/changes the local source file. If there's no local JSON to migrate, skip this step and start using the site.

Baby-care records are hosted in Cloudflare D1 rather than only on your PC, and travel between Render and Cloudflare over HTTPS. The single D1 row now holds the account store (accounts, sessions, and each account's snapshot).

## 日历照片 / Calendar photos

月历格子只显示小圆点和照片张数；点进某天后，日详情顶部是照片墙，可多选批量上传、查看大图和删除单张。照片在浏览器里压缩到长边约 2048px 并生成 480px 缩略图（同时去掉 EXIF），按 EXIF 拍摄日期归日，读不到拍摄时间时归到所选日期。照片二进制只存 Cloudflare R2，元数据存在 D1 的独立表 `baby_care_photos` 中，绝不进入同步快照，因此上传/删除照片不会和护理记录同步冲突。照片只能在登录后通过服务端读取，并按账号隔离。

启用方法：在 Cloudflare 开通 R2、创建一个私有 bucket，并创建只对该 bucket 有对象读写权限的 R2 API token；在 Render 环境变量中填写 `R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_BUCKET`（不要写进代码或仓库）。四项缺一或格式无效时照片功能会明确禁用，但护理记录不受影响。本地开发可用同样的环境变量测试，元数据会写到 `data/baby-care-photos.json`。

Cloudflare's current D1 Free limits are 5 million rows read/day, 100,000 rows written/day, 5 GB account-wide storage, 500 MB per database, and 10 databases/account; Free Time Travel retention is 7 days. This app stores one snapshot row, so normal household use should be well within query/storage quotas, though every save replaces that row. When daily limits are exceeded, D1 rejects queries until the quota resets. See [D1 pricing/quotas](https://developers.cloudflare.com/d1/platform/pricing/) and [D1 limits](https://developers.cloudflare.com/d1/platform/limits/).

Render Free services spin down after 15 minutes idle and may take about a minute to wake; their local files are ephemeral and lost on restart/redeploy. The app therefore stores production data in D1, not a Render disk. Render describes its Free tier as intended for testing/hobby use, not production; choose a paid service if consistent availability matters. See [Render Free service limitations](https://render.com/docs/free).

## Scope

This package intentionally contains only baby-care functionality. Local development defaults to the atomic JSON snapshot in `data/baby-care.json`, with IndexedDB as a visible offline fallback if the local API is unavailable. Production requires Cloudflare D1 and does not fall back to a browser-local copy on API failure. All dates are converted using the configured IANA time zone, including daylight-saving transitions.

照片可按当天、本月或全部批量下载存储原图（2048px）ZIP；同一账号在其他设备登录后也可查看和下载。
