# 宝宝护理日历 PWA

Standalone offline-first baby-care calendar extracted as a self-contained React/Vite PWA. It records baby profiles, feeding, sleep, diaper, medicine, and notes, with local reminders when notification permission is granted.

## Development

```sh
npm ci
npm test -- --run
npm run build
```

For shared LAN data, start the dependency-free Node data server in a second terminal before starting Vite:

```sh
npm run dev:data
npm run dev
```

The data server listens on `127.0.0.1:8787` and stores the validated snapshot atomically in `data/baby-care.json`. Vite proxies `/api` to it, so devices opening the Vite host over the LAN share the same state. If the server is unavailable, the app falls back to IndexedDB (or memory when IndexedDB is unavailable). The production bundle is emitted to `dist/`; the service worker caches the app shell for offline reopening.

Reminders are best-effort window timers while the app is open and visible. They are not guaranteed background notifications: timers may be delayed or stopped when the tab is backgrounded, the app is suspended, or the browser is closed, and notification permission or browser support may be unavailable.

## 批量复制护理安排 / Batch-copy care schedules

展开“复制护理安排”，选择来源日期以及目标起始、结束日期后提交。来源日期中未删除的护理事项会复制到每个有效目标日期；来源日期本身会跳过。目标日期已有的护理安排会保留，不会被覆盖（也不会阻止新增复制项）。来源事项的提醒会一并复制，并重置为未发送状态。

## Scope

This package intentionally contains only baby-care functionality. It has no remote-service imports, and all dates are converted using the configured IANA time zone, including daylight-saving transitions.
