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

## 批量复制护理安排 / Batch-copy care schedules

展开“复制护理安排”，选择来源日期以及目标起始、结束日期后提交。来源日期中未删除的护理事项会复制到每个有效目标日期；来源日期本身会跳过。目标日期已有的护理安排会保留，不会被覆盖（也不会阻止新增复制项）。来源事项的提醒会一并复制，并重置为未发送状态。

## Scope

This package intentionally contains only baby-care functionality. Shared LAN persistence is provided by the optional same-origin API with IndexedDB fallback when the API is unavailable. All dates are converted using the configured IANA time zone, including daylight-saving transitions.
