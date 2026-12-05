# 宝宝护理日历 PWA

Standalone offline-first baby-care calendar extracted as a self-contained React/Vite PWA. It records baby profiles, feeding, sleep, diaper, medicine, and notes, with local reminders when notification permission is granted.

## Development

```sh
npm ci
npm test -- --run
npm run build
```

The production bundle is emitted to `dist/`. The service worker caches the app shell for offline reopening; care data is stored locally in IndexedDB when available and falls back to an in-memory repository when IndexedDB is unavailable.

Reminders are best-effort window timers while the app is open and visible. They are not guaranteed background notifications: timers may be delayed or stopped when the tab is backgrounded, the app is suspended, or the browser is closed, and notification permission or browser support may be unavailable.

## Scope

This package intentionally contains only baby-care functionality. It has no remote-service imports, and all dates are converted using the configured IANA time zone, including daylight-saving transitions.
