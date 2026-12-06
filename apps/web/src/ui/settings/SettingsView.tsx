import { useEffect, useId, useState, type ReactNode } from "react";
import { FolderPlus, LoaderCircle, Monitor, Moon, Plug, Save, Sun, Check, Unplug } from "lucide-react";
import {
  ACCOUNT_KINDS,
  ALLOWED_COPILOT_HOSTS,
  CONCURRENCY_VALUES,
  settingsPatchSchema,
  type AccountKind,
  type DriverState,
  type Settings,
  type SettingsPatch,
  type SyncInitFoldersResponse,
} from "@hub/contracts";
import type { Tone } from "../../lib/labels";
import { syncSetupMissing } from "../../lib/memory";
import { ACCOUNT_KIND_LABELS, PERSONAL_COPILOT_URL, accountFieldCopy, rebaseForm, sameSettings, syncSetupNote } from "../../lib/settings";
import { errorText } from "../common/errors";
import { AsyncButton, BusyGroup, InlineError, useActions, useGroupBusy } from "../common/parts";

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
    accountKind: "職場（M365）か個人を選んでください",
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
export function edgeStateForSync(state: DriverState | null, kind: AccountKind = "work"): { text: string; tone: Tone; open: boolean } {
  // 個人モードでは職場モード・職場アカウントの照合をしない（サーバー C2）
  if (kind === "personal" && state === "account_mismatch") return { text: "アカウントが不一致（専用 Edge のサインイン先を確認）", tone: "warn", open: false };
  if (kind === "personal" && state === "work_mode_required") return { text: "接続中", tone: "ok", open: false };
  // 個人モードの自動操作は個人の Microsoft アカウントでサインインする（SharePoint を使うときの職場アカウントは下の案内で別に出す）
  if (kind === "personal" && state === "signin_required")
    return { text: "サインインが必要（専用 Edge で Microsoft アカウントにサインイン）", tone: "warn", open: false };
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

/** BusyGroup の中の普通のボタン（群のどれかが通信中なら無効） */
function GroupButton({ className, onClick, children }: { className: string; onClick: () => void; children: ReactNode }) {
  const busy = useGroupBusy();
  return (
    <button type="button" className={className} disabled={busy} onClick={onClick}>
      {children}
    </button>
  );
}

export function SettingsView({
  version,
  device,
  dataDir,
  cdpState,
  stored,
}: {
  version: string;
  device: string;
  dataDir: string;
  cdpState: DriverState | null;
  /** ストアが持つ保存済み設定（`settings.changed` で取り直される）。変わったら基準値だけ載せ替える */
  stored: Settings | null;
}) {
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
  // 外から設定が変わったら（API・別タブ・自分の保存）、未保存の編集は保ったまま基準値を載せ替える
  const [seen, setSeen] = useState<Settings | null>(stored);
  if (stored !== seen) {
    setSeen(stored);
    if (stored && base && form && !sameSettings(stored, base)) {
      setBase(stored);
      setForm(rebaseForm(base, form, stored));
    }
  }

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
        if (alive) setLoadError(errorText(e));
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
  const kind = form.accountKind;
  const personal = kind === "personal";
  const accountCopy = accountFieldCopy(kind);
  const edge = edgeStateForSync(cdpState, base.accountKind);
  const spNote = syncSetupNote(kind, base.account, base.site, dirty);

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
            <Row
              label="アカウント種別"
              hint={
                personal
                  ? "個人の Microsoft アカウントで使う Copilot です。「職場」モードの照合をしません。選べるモデルは自動・クイック応答・Think Deeper だけで、Claude・GPT を指定した依頼は自動で実行します。"
                  : undefined
              }
              error={errors.accountKind}
            >
              <div className="seg" role="group" aria-label="アカウント種別">
                {ACCOUNT_KINDS.map((k) => (
                  <button type="button" key={k} aria-pressed={kind === k} onClick={() => set("accountKind", k)}>
                    {ACCOUNT_KIND_LABELS[k]}
                  </button>
                ))}
              </div>
            </Row>
            <Row label={accountCopy.label} hint={accountCopy.hint} htmlFor={ids.account} error={errors.account}>
              <input id={ids.account} className="input" value={form.account} maxLength={256} autoComplete="off" onChange={(e) => set("account", e.target.value)} />
            </Row>
            <Row
              label="Copilot の URL"
              hint={
                personal ? (
                  <>
                    個人アカウントでは <code>{PERSONAL_COPILOT_URL}</code> を使います（m365.cloud.microsoft から転送された画面も同じ Copilot として扱います）。
                    {form.copilotUrl !== PERSONAL_COPILOT_URL ? (
                      <>
                        {" "}
                        <button type="button" className="inline-link" onClick={() => set("copilotUrl", PERSONAL_COPILOT_URL)}>
                          この URL を入れる
                        </button>
                      </>
                    ) : null}
                  </>
                ) : (
                  `使えるのは ${ALLOWED_COPILOT_HOSTS.join("・")} のみです。`
                )
              }
              htmlFor={ids.url}
              error={errors.copilotUrl}
            >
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
            desc={
              personal
                ? "サイト URL が空欄なら、長期記憶はこの端末だけで完結します。SharePoint 同期は職場アカウントが前提で、個人の Microsoft アカウントだけでは使えません。"
                : "サイト URL が空欄なら、長期記憶はこの端末だけで完結します。同期するには、職場アカウントとサイト URL を保存 → 専用 Edge を開いてサインイン → フォルダー初期化 の順に進めます。"
            }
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
                          setSpError(errorText(e));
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
                    setSpError(errorText(e));
                  }
                }}
              />
              {folders ? (
                <p className="frow-h">
                  作成 {folders.created.length} 件・既存 {folders.existing.length} 件（<code>{folders.root}</code>）
                </p>
              ) : null}
            </Row>
            {spNote ? (
              <p className="sp-need" role="note">
                {spNote}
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
            {saved && !dirty ? (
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
          {/* 「元に戻す」と「保存」は同じ対象（未保存の変更）への操作：busy を 1 つ共有する */}
          <BusyGroup>
            {dirty ? (
              <GroupButton className="btn ghost" onClick={() => setForm(base)}>
                元に戻す
              </GroupButton>
            ) : null}
            <AsyncButton
              className={dirty && valid ? "btn primary" : "btn"}
              icon={<Save aria-hidden="true" />}
              label="保存"
              busyLabel="保存中"
              disabled={!dirty || !valid}
              onRun={async () => {
                setSaveError(null);
                // 送った値。保存中に編集された項目は、応答で消さずに新しい基準値の上へ載せ直す
                const sent = form;
                try {
                  const next = await actions.saveSettings(patch);
                  setBase(next);
                  setForm((cur) => (cur ? rebaseForm(sent, cur, next) : next));
                  // 「保存しました」は未保存の差分が残っていないときだけ出す（表示側で dirty と組み合わせる）
                  setSaved(true);
                } catch (e) {
                  setSaveError(errorText(e));
                }
              }}
            />
          </BusyGroup>
        </div>
      </div>
    </div>
  );
}
