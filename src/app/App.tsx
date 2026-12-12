import { useEffect, useState } from "react";
import { BabyCareScreen } from "../features/baby-care/BabyCareScreen";
import { BabyCareService } from "../domain/baby-care/service";
import { IndexedDbBabyCareRepository, MemoryBabyCareRepository } from "../domain/baby-care/storage";
import { RemoteBabyCareRepository } from "../domain/baby-care/remoteStorage";
import type { BabyCareRepository } from "../domain/baby-care/types";
import { createBrowserAlarmHooks } from "./babyCareAlarms";

function createLocalRepository(): BabyCareRepository {
  try { return new IndexedDbBabyCareRepository(); }
  catch { return new MemoryBabyCareRepository(); }
}

export function App() {
  const [service, setService] = useState<BabyCareService | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offlineFallback, setOfflineFallback] = useState(false);
  const [syncLabel, setSyncLabel] = useState("家庭共享");

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        let repository: BabyCareRepository;
        let usingOfflineFallback = false;
        try {
          const remote = new RemoteBabyCareRepository();
          const remoteSnapshot = await remote.load();
          if (remoteSnapshot === null && !import.meta.env.PROD) {
            const local = createLocalRepository();
            const localSnapshot = await local.load();
            if (localSnapshot) await remote.save(localSnapshot);
          }
          repository = remote;
        } catch (reason) {
          if (import.meta.env.PROD) throw reason;
          repository = createLocalRepository();
          usingOfflineFallback = true;
        }
        const next = new BabyCareService(repository, { alarmHooks: createBrowserAlarmHooks() });
        await next.ready();
        if (active) { setOfflineFallback(usingOfflineFallback); setService(next); }
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : "无法加载护理日历");
      }
    })();
    return () => { active = false; };
  }, []);

  // Keep shared data fresh across devices: poll while visible and
  // refresh immediately when the app comes back to the foreground.
  useEffect(() => {
    if (!service || offlineFallback) return;
    let stopped = false;
    let inFlight = false;
    const sync = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      try {
        await service.refresh();
        if (!stopped) {
          const time = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
          setSyncLabel(`已同步 ${time}`);
        }
      } catch {
        if (!stopped) setSyncLabel("同步重试中");
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => void sync(), 15_000);
    const onVisible = () => { if (document.visibilityState === "visible") void sync(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    void sync();
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [service, offlineFallback]);

  if (error) return <main className="app-shell"><section className="surface-card"><h1>宝宝护理日历</h1><p role="alert">{error}</p><button type="button" onClick={() => window.location.reload()}>重试</button></section></main>;
  if (!service) return <main className="app-shell"><section className="surface-card"><p>正在加载护理日历…</p></section></main>;
  return <>
    {offlineFallback && <div className="app-sync-status" role="status">共享数据服务暂不可用，当前使用本设备的离线数据。</div>}
    <BabyCareScreen service={service} syncLabel={offlineFallback ? "本机离线" : syncLabel} />
  </>;
}
