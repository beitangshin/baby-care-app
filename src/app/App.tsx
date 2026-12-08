import { useEffect, useState, type FormEvent } from "react";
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
  const [authChecked, setAuthChecked] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let active = true;
    void fetch("/api/auth/session", { headers: { Accept: "application/json" }, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("登录状态检查失败");
        return response.json() as Promise<{ required: boolean; authenticated: boolean }>;
      })
      .then((session) => {
        if (!active) return;
        setAuthRequired(session.required);
        setAuthenticated(!session.required || session.authenticated);
        setAuthChecked(true);
      })
      .catch(() => {
        if (!active) return;
        if (import.meta.env.PROD) setError("无法连接服务器，请检查网络后重试。");
        else { setAuthRequired(false); setAuthenticated(true); }
        setAuthChecked(true);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!authChecked || !authenticated || service || error) return;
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
  }, [authChecked, authenticated, service, error]);

  async function logIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSubmitting(true); setAuthError(null);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!response.ok) throw new Error(response.status === 429 ? "尝试次数过多，请稍后再试。" : "密码不正确，请重试。");
      setPassword(""); setAuthenticated(true);
    } catch (reason) { setAuthError(reason instanceof Error ? reason.message : "登录失败"); }
    finally { setSubmitting(false); }
  }

  async function logOut() {
    await fetch("/api/auth/logout", { method: "POST" });
    setService(null); setAuthenticated(false); setAuthChecked(true); setError(null);
  }

  if (error) return <main className="app-shell"><section className="surface-card"><h1>宝宝护理日历</h1><p role="alert">{error}</p><button type="button" onClick={() => window.location.reload()}>重试</button></section></main>;
  if (!authChecked || (authRequired && !authenticated) || !service) {
    if (authChecked && authRequired && !authenticated) {
      return <main className="app-shell"><section className="surface-card" style={{ maxWidth: 420, margin: "10vh auto", padding: 28 }}>
        <h1>宝宝护理日历</h1><p>请输入访问密码以查看家庭护理记录。</p>
        <form onSubmit={logIn}>
          <label htmlFor="access-password">访问密码</label>
          <input id="access-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          {authError && <p role="alert">{authError}</p>}
          <button type="submit" disabled={submitting}>{submitting ? "正在验证…" : "登录"}</button>
        </form>
      </section></main>;
    }
    return <main className="app-shell"><section className="surface-card"><p>正在加载护理日历…</p></section></main>;
  }
  return <>
    {authRequired && <button type="button" onClick={() => void logOut()} style={{ position: "fixed", zIndex: 20, right: 12, top: 12 }}>退出登录</button>}
    {offlineFallback && <div className="app-sync-status" role="status">共享数据服务暂不可用，当前使用本设备的离线数据。</div>}
    <BabyCareScreen service={service} />
  </>;
}
