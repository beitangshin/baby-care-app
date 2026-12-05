import { useEffect, useState } from "react";
import { BabyCareScreen } from "../features/baby-care/BabyCareScreen";
import { BabyCareService } from "../domain/baby-care/service";
import { IndexedDbBabyCareRepository, MemoryBabyCareRepository } from "../domain/baby-care/storage";
import { RemoteBabyCareRepository } from "../domain/baby-care/remoteStorage";
import type { BabyCareRepository } from "../domain/baby-care/types";
import { createBrowserAlarmHooks } from "./babyCareAlarms";

function createLocalRepository(): BabyCareRepository {
  try {
    return new IndexedDbBabyCareRepository();
  } catch {
    return new MemoryBabyCareRepository();
  }
}

export function App() {
  const [service, setService] = useState<BabyCareService | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offlineFallback, setOfflineFallback] = useState(false);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        let repository: BabyCareRepository;
        let usingOfflineFallback = false;
        try {
          // The Vite proxy keeps this same-origin on localhost and LAN clients alike.
          const remote = new RemoteBabyCareRepository();
          const remoteSnapshot = await remote.load();
          // One-time migration makes an existing local-only profile available to every device
          // when the shared server has not been initialized yet.
          if (remoteSnapshot === null) {
            const local = createLocalRepository();
            const localSnapshot = await local.load();
            if (localSnapshot) await remote.save(localSnapshot);
          }
          repository = remote;
        } catch {
          repository = createLocalRepository();
          usingOfflineFallback = true;
        }
        const next = new BabyCareService(repository, { alarmHooks: createBrowserAlarmHooks() });
        await next.ready();
        if (active) {
          setOfflineFallback(usingOfflineFallback);
          setService(next);
        }
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : "无法加载护理日历");
      }
    })();
    return () => { active = false; };
  }, []);

  if (error) {
    return <main className="app-shell"><section className="surface-card"><h1>宝宝护理日历</h1><p role="alert">{error}</p></section></main>;
  }
  if (!service) {
    return <main className="app-shell"><section className="surface-card"><p>正在加载护理日历…</p></section></main>;
  }
  return (
    <>
      {offlineFallback && <div className="app-sync-status" role="status">共享数据服务暂不可用，当前使用本设备的离线数据。</div>}
      <BabyCareScreen service={service} />
    </>
  );
}
