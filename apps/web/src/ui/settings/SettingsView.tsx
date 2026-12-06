import { useEffect, useId, useState, type ReactNode } from "react";
import { FolderPlus, LoaderCircle, Monitor, Moon, Plug, Save, Sun, Check, Unplug } from "lucide-react";
import {
  ALLOWED_COPILOT_HOSTS,
  CONCURRENCY_VALUES,
  settingsPatchSchema,
  type DriverState,
  type Settings,
  type SettingsPatch,
  type SyncInitFoldersResponse,
} from "@hub/contracts";
import { apiErrorText, type Tone } from "../../lib/labels";
import { syncSetupMissing } from "../../lib/memory";
import { HubApiError } from "../../runtime/api";
import { AsyncButton, BusyGroup, InlineError, useActions } from "../common/parts";

export type ThemeChoice = "auto" | "light" | "dark";

export function readTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem("hub-theme");
    return v === "light" || v === "dark" ? v : "auto";
  } catch {
    return "auto";
  }
}

export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === "auto") delete root.dataset.theme;
  else root.dataset.theme = choice;
  try {
    if (choice === "auto") localStorage.removeItem("hub-theme");
    else localStorage.setItem("hub-theme", choice);
  } catch {
    /* 保存できなくても今回の表示には反映する */
  }
}

/** 変更されたキーだけを PATCH 用に取り出す */
export function changedKeys(base: Settings, next: Settings): SettingsPatch {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(next) as (keyof Settings)[]) if (next[k] !== base[k]) out[k] = next[k];
  return out;
}

/** フィールド別の検証エラー（API と同じ settingsPatchSchema で判定） */
export function fieldErrors(patch: SettingsPatch): Partial<Record<keyof Settings, string>> {
  const r = settingsPatchSchema.safeParse(patch);
  if (r.success) return {};
  const msg: Partial<Record<keyof Settings, string>> = {};
  const text: Record<keyof Settings, string> = {
    automation: "ON か OFF を選んでください",
    account: "256 字以内で入力してください",
    copilotUrl: `https:// で始まる ${ALLOWED_COPILOT_HOSTS.join("・")} の URL を入力してください`,
    cdpPort: "1024〜65535 の整数を入力してください",
    defaultConcurrency: `${CONCURRENCY_VALUES.join("・")} から選んでください`,
    site: "https:// で始まるサイトの URL を入力してください（空欄ならローカルのみ）",
    library: "文字・数字・空白・_・- だけで入力してください",
    baseFolder: "/ 区切りのフォルダー名を入力してください（\" * : < > ? \\ | % は使えません）",
  };
  for (const issue of r.error.issues) {
    const k = issue.path[0] as keyof Settings | undefined;
    if (k && k in text) msg[k] = text[k];
  }
  return msg;
}

/** SharePoint 節に出す専用 Edge の状態（未接続／サインインが必要／接続中 ほか） */
export function edgeStateForSync(state: DriverState | null): { text: string; tone: Tone; open: boolean } {
  switch (state) {
    case "ready":
    case "busy":
      return { text: "接続中", tone: "ok", open: false };
    case "connecting":
      return { text: "起動中", tone: "run", open: false };
    case "signin_required":
      return { text: "サインインが必要（専用 Edge で職場アカウントにサインイン）", tone: "warn", open: false };
    case "account_mismatch":
      return { text: "職場アカウントが不一致（専用 Edge のサインイン先を確認）", tone: "warn", open: false };
    case "work_mode_required":
      return { text: "接続中（Copilot は「職場」モードへの切り替えが必要）", tone: "warn", open: false };
    case "profile_mismatch":
      return { text: "専用 Edge ではないブラウザーに接続しています", tone: "bad", open: true };
    case "error":
      return { text: "接続エラー", tone: "bad", open: true };
    case "offline":
    case null:
      return { text: "未接続", tone: "idle", open: true };
  }
}

function Section({ title, desc, children }: { title: string; desc?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section className="ssec" aria-labelledby={id}>
      <div className="ssec-head">
        <h3 className="ssec-title" id={id}>
          {title}
        </h3>
        {desc ? <p className="ssec-desc">{desc}</p> : null}
      </div>
      <div className="ssec-body">{children}</div>
    </section>
  );
}

function Row({ label, hint, error, htmlFor, children }: { label: string; hint?: ReactNode; error?: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className={error ? "frow-s invalid" : "frow-s"}>
      <div className="frow-l">
        {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span>{label}</span>}
      </div>
      <div className="frow-c">
        {children}
        {hint ? <p className="frow-h">{hint}</p> : null}
        {error ? (
          <p className="ferr" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function SettingsView({ version, device, dataDir, cdpState }: { version: string; device: string; dataDir: string; cdpState: DriverState | null }) {
  const actions = useActions();
  const [base, setBase] = useState<Settings | null>(null);
  const [form, setForm] = useState<Settings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  const [folders, setFolders] = useState<SyncInitFoldersResponse | null>(null);
  const [spError, setSpError] = useState<string | null>(null);
  const ids = { account: useId(), url: useId(), port: useId(), site: useId(), lib: useId(), base: useId() };

  useEffect(() => {
    let alive = true;
    actions
      .loadSettings()
      .then((s) => {
        if (!alive) return;
        setBase(s);
        setForm(s);
      })
      .catch((e: unknown) => {
        if (alive) setLoadError(e instanceof HubApiError ? apiErrorText(e.code) : String(e));
      });
    return () => {
      alive = false;
    };
  }, [actions]);

  if (loadError) {
    return (
      <div className="scroll" data-shot-scroll="">
        <div className="col page">
          <InlineError message={loadError} />
        </div>
      </div>
    );
  }
  if (!base || !form) {
    return (
      <div className="scroll" data-shot-scroll="">
        <div className="col page">
          <p className="pending-line">
            <LoaderCircle className="spin" aria-hidden="true" />
            設定を読み込んでいます
          </p>
        </div>
      </div>
    );
  }

  const patch = changedKeys(base, form);
  const dirty = Object.keys(patch).length > 0;
  const errors = fieldErrors(patch);
  const valid = Object.keys(errors).length === 0;
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => {
    setSaved(false);
    setForm({ ...form, [k]: v });
  };
  // SharePoint の操作は「保存済み」の職場アカウントとサイト URL の両方が要る（サーバーは片方でも欠けると SETUP_REQUIRED）
  const spMissing = syncSetupMissing(base.account, base.site);
  const spReady = spMissing.length === 0;
  const edge = edgeStateForSync(cdpState);
  const errText = (e: unknown) => (e instanceof HubApiError ? apiErrorText(e.code) : e instanceof Error ? e.message : String(e));

  return (
    <div className="settings-wrap">
      <div className="scroll" data-shot-scroll="">
        <div className="col page">
          <div className="page-head">
            <h2 className="page-title">設定</h2>
          </div>

          <Section title="接続" desc="Copilot を動かす専用 Edge とのつなぎ方です。">
            <Row label="自動操作" hint="OFF のときは各段で「手動で進める」手順を表示します。">
              <div className="seg" role="group" aria-label="自動操作">
                <button type="button" aria-pressed={form.automation} onClick={() => set("automation", true)}>
                  ON
                </button>
                <button type="button" aria-pressed={!form.automation} onClick={() => set("automation", false)}>
                  OFF
                </button>
              </div>
            </Row>
            <Row label="職場アカウント" hint="専用 Edge のサインイン先と照合します。" htmlFor={ids.account} error={errors.account}>
              <input id={ids.account} className="input" value={form.account} maxLength={256} autoComplete="off" onChange={(e) => set("account", e.target.value)} />
            </Row>
            <Row label="Copilot の URL" hint={`使えるのは ${ALLOWED_COPILOT_HOSTS.join("・")} のみです。`} htmlFor={ids.url} error={errors.copilotUrl}>
              <input id={ids.url} className="input mono" value={form.copilotUrl} inputMode="url" onChange={(e) => set("copilotUrl", e.target.value)} />
            </Row>
            <Row label="CDP ポート" hint="1024〜65535" htmlFor={ids.port} error={errors.cdpPort}>
              <input
                id={ids.port}
                className="input mono short"
                inputMode="numeric"
                value={Number.isFinite(form.cdpPort) ? String(form.cdpPort) : ""}
                onChange={(e) => set("cdpPort", e.target.value.trim() === "" ? Number.NaN : Number(e.target.value))}
              />
            </Row>
          </Section>

          <Section title="実行" desc="新しい依頼の既定値です。依頼ごとに入力欄の下で変えられます。">
            <Row label="同時上限の既定" hint="同時に動かすワーカーの最大数">
              <div className="seg" role="group" aria-label="同時上限の既定">
                {CONCURRENCY_VALUES.map((n) => (
                  <button type="button" key={n} className="mono" aria-pressed={form.defaultConcurrency === n} onClick={() => set("defaultConcurrency", n)}>
                    {n}
                  </button>
                ))}
              </div>
            </Row>
          </Section>

          <Section
            title="SharePoint 同期（任意）"
            desc="サイト URL が空欄なら、長期記憶はこの端末だけで完結します。同期するには、職場アカウントとサイト URL を保存 → 専用 Edge を開いてサインイン → フォルダー初期化 の順に進めます。"
          >
            <Row label="サイト URL" hint="例：https://（会社のSharePoint）/sites/（チーム名）" htmlFor={ids.site} error={errors.site}>
              <input id={ids.site} className="input mono" value={form.site} inputMode="url" placeholder="空欄＝ローカルのみ" onChange={(e) => set("site", e.target.value.trim())} />
            </Row>
            <Row label="ライブラリ" htmlFor={ids.lib} error={errors.library}>
              <input id={ids.lib} className="input" value={form.library} onChange={(e) => set("library", e.target.value)} />
            </Row>
            <Row label="基点フォルダー" hint="ライブラリ内の / 区切りのパス。空欄ならライブラリ直下" htmlFor={ids.base} error={errors.baseFolder}>
              <input id={ids.base} className="input mono" value={form.baseFolder} onChange={(e) => set("baseFolder", e.target.value)} />
            </Row>
            <Row
              label="専用 Edge"
              hint={
                spReady
                  ? "同期は専用 Edge でサインインした SharePoint を使います（自動操作が OFF でも同じ）。開いたら職場アカウントでサインインしてください。"
                  : undefined
              }
            >
              <BusyGroup>
                <div className="sp-line">
                  <span className={`st ${edge.tone}`} role="status">
                    {edge.tone === "ok" ? <Plug aria-hidden="true" /> : <Unplug aria-hidden="true" />}
                    <span>{edge.text}</span>
                  </span>
                  {edge.open ? (
                    <AsyncButton
                      className="btn sm"
                      icon={<Plug aria-hidden="true" />}
                      label="専用 Edge を開く"
                      busyLabel="起動中"
                      disabled={!spReady || dirty}
                      onRun={async () => {
                        setSpError(null);
                        try {
                          await actions.connectCdp();
                        } catch (e) {
                          setSpError(errText(e));
                        }
                      }}
                    />
                  ) : null}
                </div>
              </BusyGroup>
            </Row>
            <Row label="フォルダー初期化" hint="canonical・inbox・archive・archive/versions を作ります。保存済みの設定に対して実行します。">
              <AsyncButton
                className="btn"
                icon={<FolderPlus aria-hidden="true" />}
                label="フォルダーを初期化"
                busyLabel="作成中"
                disabled={!spReady || dirty}
                onRun={async () => {
                  setSpError(null);
                  try {
                    setFolders(await actions.initFolders());
                  } catch (e) {
                    setSpError(errText(e));
                  }
                }}
              />
              {folders ? (
                <p className="frow-h">
                  作成 {folders.created.length} 件・既存 {folders.existing.length} 件（<code>{folders.root}</code>）
                </p>
              ) : null}
            </Row>
            {!spReady && base.site !== "" ? (
              <p className="sp-need" role="note">
                {spMissing.join("と")}を保存すると、専用 Edge を開いてフォルダーを初期化できます。
              </p>
            ) : !spReady ? (
              <p className="sp-need" role="note">
                同期する場合は、上の「職場アカウント」とサイト URL を保存してから、専用 Edge を開いてサインイン → フォルダーを初期化 の順に進めます。
              </p>
            ) : dirty ? (
              <p className="sp-need" role="note">
                先に変更を保存してください。
              </p>
            ) : null}
            <InlineError message={spError} />
          </Section>

          <Section title="外観" desc="この画面の配色です（この端末のブラウザにだけ保存）。">
            <Row label="テーマ">
              <div className="seg" role="group" aria-label="テーマ">
                {(
                  [
                    ["auto", "自動", <Monitor key="m" aria-hidden="true" />],
                    ["light", "ライト", <Sun key="s" aria-hidden="true" />],
                    ["dark", "ダーク", <Moon key="d" aria-hidden="true" />],
                  ] as const
                ).map(([v, l, icon]) => (
                  <button
                    type="button"
                    key={v}
                    aria-pressed={theme === v}
                    onClick={() => {
                      setTheme(v);
                      applyTheme(v);
                    }}
                  >
                    {icon}
                    {l}
                  </button>
                ))}
              </div>
            </Row>
          </Section>

          <Section title="このアプリについて">
            <dl className="about">
              <div>
                <dt>版</dt>
                <dd className="mono">{version}</dd>
              </div>
              <div>
                <dt>端末</dt>
                <dd className="mono">{device || "—"}</dd>
              </div>
              <div>
                <dt>データの保存場所</dt>
                <dd className="mono path">{dataDir || "—"}</dd>
              </div>
            </dl>
          </Section>
        </div>
      </div>
      <div className="savebar">
        <div className="col savebar-in">
          <span className="savebar-state" aria-live="polite">
            {saved ? (
              <span className="st ok">
                <Check aria-hidden="true" />
                <span>保存しました</span>
              </span>
            ) : dirty ? (
              `未保存の変更 ${Object.keys(patch).length} 件`
            ) : (
              "変更はありません"
            )}
          </span>
          <InlineError message={saveError} />
          {dirty ? (
            <button type="button" className="btn ghost" onClick={() => setForm(base)}>
              元に戻す
            </button>
          ) : null}
          <AsyncButton
            className={dirty && valid ? "btn primary" : "btn"}
            icon={<Save aria-hidden="true" />}
            label="保存"
            busyLabel="保存中"
            disabled={!dirty || !valid}
            onRun={async () => {
              setSaveError(null);
              try {
                const s = await actions.saveSettings(patch);
                setBase(s);
                setForm(s);
                setSaved(true);
              } catch (e) {
                setSaveError(e instanceof HubApiError ? apiErrorText(e.code) : String(e));
              }
            }}
          />
        </div>
      </div>
    </div>
  );
}
