import { useEffect, useState, useSyncExternalStore } from "react";
import { ActionsContext } from "../ui/common/parts";
import { AppView, BootScreen, FatalScreen, SessionExpiredScreen } from "../ui/AppView";
import { HubStore } from "./store";

const LIVE = new Set(["running", "queued", "waiting_user", "needs_attention"]);

/** 1 秒ごとの経過時間更新（実行中の run があるときだけ） */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

export function LiveApp() {
  const [store] = useState(() => new HubStore());
  const state = useSyncExternalStore(store.subscribe, store.getState);
  useEffect(() => {
    void store.boot();
    return () => store.dispose();
  }, [store]);
  const active = state.data?.runs.some((r) => LIVE.has(r.status)) ?? false;
  const now = useNow(active || state.route.view === "memory");

  if (state.phase === "expired") return <SessionExpiredScreen />;
  if (state.phase === "fatal") return <FatalScreen message={state.fatal} onRetry={() => void store.boot()} />;
  if (state.phase === "boot") return <BootScreen />;
  return (
    <ActionsContext.Provider value={store.actions}>
      <AppView shell={store.shellData(now)} chat={store.chatData()} />
    </ActionsContext.Provider>
  );
}
