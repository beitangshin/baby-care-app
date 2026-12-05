import { useEffect, useState } from "react";
import { BabyCareScreen } from "../features/baby-care/BabyCareScreen";
import { BabyCareService } from "../domain/baby-care/service";
import { IndexedDbBabyCareRepository, MemoryBabyCareRepository } from "../domain/baby-care/storage";
import { createBrowserAlarmHooks } from "./babyCareAlarms";

export function App() {
  const [service, setService] = useState<BabyCareService | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        let repository: IndexedDbBabyCareRepository | MemoryBabyCareRepository;
        try {
          repository = new IndexedDbBabyCareRepository();
        } catch {
          repository = new MemoryBabyCareRepository();
        }
        const next = new BabyCareService(repository, { alarmHooks: createBrowserAlarmHooks() });
        await next.ready();
        if (active) setService(next);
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
  return <BabyCareScreen service={service} />;
}
