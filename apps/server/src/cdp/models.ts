import {
  COPILOT_SURFACE_HOSTS,
  MODEL_KEYS,
  type AccountKind,
  type ModelKey,
} from "@hub/contracts";
import { Fault } from "../db/store";
import type { ModelsConfig } from "./config";
import {
  domModelMenuStep,
  type ModelMenuItem,
  type ModelMenuState,
} from "./dom";
import type { Clock, PageTransport } from "./transport";

export interface ModelInventoryItem {
  label: string;
  subText: string;
  testId?: string;
  disabled: boolean;
  checked: boolean;
  trigger?: boolean;
  branch: string[];
}

/** Get-AllinModelVersionTuple 忠実移植 */
export function getModelVersionTuple(text: string): string {
  if (!text) return "";
  const clean = text.replace(/\bmicrosoft\s*365\b/gi, " ");
  let m = /(?:\bgpt|\bclaude|\bopus|\bsonnet|\bhaiku)(?:[\s-]*(?:opus|sonnet|haiku))?[\s\-v:]*([0-9]+(?:\.[0-9]+)*)/i.exec(
    clean,
  );
  if (!m) {
    m = /(?<![A-Za-z0-9.])([0-9]+(?:\.[0-9]+)*)/.exec(clean);
  }
  if (!m) return "";
  let raw = m[1].replace(/(?:\.0)+$/, "");
  if (!raw) raw = "0";
  return raw
    .split(".")
    .map((part) => part.padStart(12, "0"))
    .join(".");
}

/** Get-AllinModelIdentity 忠実移植 */
export function getModelIdentity(item: Pick<ModelInventoryItem, "label" | "branch">): string {
  const lbl = item.label;
  const b = (item.branch || []).filter(Boolean);
  if (b.length && !/gpt|claude|opus|sonnet|haiku/i.test(lbl)) {
    return [...b, lbl].join(" / ");
  }
  return lbl;
}

/** Get-AllinLimitedModelName 忠実移植 */
export function getLimitedModelName(label: string, banner: string): string {
  if (label && !/^(自動選択|自動|auto|automatic|既定|default)\b/i.test(label)) {
    return label.trim();
  }
  if (banner) {
    const m1 = /今週の\s*(.{1,40}?)\s*アクセス/.exec(banner);
    if (m1) return m1[1].trim();
    const m2 = /your\s+(?:(?:weekly|monthly|daily)\s+)?(.{1,40}?)\s+access/i.exec(banner);
    if (m2) return m2[1].trim();
  }
  return "指定のモデル";
}

/** Test-AllinBannerNamesModel 忠実移植 */
export function bannerNamesModel(bannerText: string, names: string[]): boolean {
  let m = /今週の\s*(.{1,40}?)\s*アクセス/.exec(bannerText || "");
  if (!m) {
    m = /your\s+(?:(?:weekly|monthly|daily)\s+)?(.{1,40}?)\s+access/i.exec(
      bannerText || "",
    );
  }
  if (!m) return true;
  const norm = (s: string): string =>
    s.replace(/[\s\-_/・()（）]/g, "").toLowerCase();
  const want = norm(m[1]);
  if (!want) return true;
  const have = names.filter(Boolean).map(norm).filter(Boolean);
  if (!have.length) return true;
  return have.some((h) => h.includes(want) || want.includes(h));
}

/** Test-AllinModelLabelMatch 忠実移植 */
export function matchModelLabel(
  current: string,
  targetLabel: string,
  inventory: ReadonlyArray<Pick<ModelInventoryItem, "label">> = [],
  options: { allowSpacePrefix?: boolean } = {},
): boolean {
  const norm = (s: string): string =>
    s
      .replace(/\s+/g, " ")
      .trim()
      .replace(/([…‥]+|\.{2,})$/, "")
      .trim();
  const hadEllipsis = /([…‥]+|\.{2,})\s*$/.test(current || "");
  const c = norm(current || "");
  const t = norm(targetLabel || "");
  if (!c || !t) return false;
  if (c.toLowerCase() === t.toLowerCase()) return true;
  if (
    options.allowSpacePrefix &&
    c.length >= 2 &&
    t.toLowerCase().startsWith(c.toLowerCase() + " ")
  ) {
    const others = inventory.filter((item) => {
      const il = norm(item.label).toLowerCase();
      return (
        Boolean(il) &&
        il !== t.toLowerCase() &&
        (il === c.toLowerCase() || il.startsWith(c.toLowerCase() + " "))
      );
    });
    if (others.length === 0) return true;
  }
  if (hadEllipsis && c.length >= 6 && t.toLowerCase().startsWith(c.toLowerCase())) {
    const others = inventory.filter((item) => {
      const il = norm(item.label);
      return (
        Boolean(il) &&
        il.toLowerCase() !== t.toLowerCase() &&
        il.toLowerCase().startsWith(c.toLowerCase())
      );
    });
    if (others.length === 0) return true;
  }
  for (const kw of ["opus", "sonnet", "haiku"]) {
    const re = new RegExp(`\\b${kw}\\b`, "i");
    if (re.test(t) !== re.test(c)) return false;
  }
  if (/\bgpt\b/i.test(t) !== /\bgpt\b/i.test(c)) return false;
  const vc = getModelVersionTuple(c);
  const vt = getModelVersionTuple(t);
  if (vt !== vc) return false;
  const stripVendor = (s: string): string =>
    s.replace(/^(?:anthropic|claude|openai|microsoft(?:\s+365)?)\s+/i, "").trim();
  const cc = stripVendor(c).toLowerCase();
  const tc = stripVendor(t).toLowerCase();
  if (
    cc.length >= 4 &&
    (cc === tc || t.toLowerCase().includes(cc) || c.toLowerCase().includes(tc))
  ) {
    return true;
  }
  return false;
}

/**
 * 使い切りモデル共有トラッカー（AllinExhaustedModels / AllinExhaustedGen 忠実移植）。
 * 同一ドライバー内の全セッション（オーケストレーター＋並列ワーカー）で共有する。
 */
export class ModelExhaustionTracker {
  private keys = new Set<ModelKey>();
  private labels = new Set<string>();
  private _gen = 0;

  get gen(): number {
    return this._gen;
  }

  markExhausted(key: ModelKey | null, label = "", identity = ""): boolean {
    let added = false;
    if (key && key !== "auto" && !this.keys.has(key)) {
      this.keys.add(key);
      added = true;
    }
    const id = identity || label;
    const candidates = [
      id,
      label && (id === label || /gpt|claude|opus|sonnet|haiku/i.test(label))
        ? label
        : "",
    ].filter(Boolean);
    for (const k of candidates) {
      if (!this.labels.has(k)) {
        this.labels.add(k);
        added = true;
      }
    }
    if (added) this._gen++;
    return added;
  }

  isKeyExhausted(key: ModelKey): boolean {
    return key !== "auto" && this.keys.has(key);
  }

  isLabelExhausted(
    label: string,
    inventory: ReadonlyArray<Pick<ModelInventoryItem, "label">> = [],
  ): boolean {
    if (!label) return false;
    if (this.labels.has(label)) return true;
    for (const k of this.labels) {
      if (matchModelLabel(label, k, inventory)) return true;
    }
    return false;
  }

  isItemExhausted(
    item: Pick<ModelInventoryItem, "label" | "branch">,
    inventory: ReadonlyArray<Pick<ModelInventoryItem, "label">> = [],
  ): boolean {
    const id = getModelIdentity(item);
    return (
      this.labels.has(item.label) ||
      this.labels.has(id) ||
      this.isLabelExhausted(item.label, inventory)
    );
  }

  exhausted(): ModelKey[] {
    return MODEL_KEYS.filter((k) => this.keys.has(k));
  }

  reset(): void {
    this.keys.clear();
    this.labels.clear();
    this._gen = 0;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Get-AllinModelCandidates 忠実移植 */
export function selectModelCandidates(
  items: ReadonlyArray<ModelInventoryItem>,
  specs: ReadonlyArray<string>,
  tracker?: ModelExhaustionTracker,
  options: { includeExhausted?: boolean; includeDisabled?: boolean; includeTestId?: boolean } = {},
): ModelInventoryItem[] {
  const seen = new Set<string>();
  const out: ModelInventoryItem[] = [];
  const tokens = specs.flatMap((s) => s.split(/[,、\r\n]+/));

  for (const rawToken of tokens) {
    const key = rawToken
      .trim()
      .replace(/\s+/g, " ")
      .replace(/\s*:\s*/g, ":")
      .toLowerCase();
    if (!key || key === "auto" || key === "none") continue;

    interface ScoredRow {
      item: ModelInventoryItem;
      id: string;
      tier: number;
      version: string;
      variant: number;
      sortLabel: string;
    }
    const rows: ScoredRow[] = [];

    for (const item of items) {
      const label = item.label;
      const id = getModelIdentity(item);
      if (
        (item.disabled && !options.includeDisabled) ||
        item.trigger ||
        seen.has(id) ||
        (!options.includeExhausted && tracker?.isItemExhausted(item, items))
      ) {
        continue;
      }
      const matchText = [
        ...(item.branch || []),
        label,
        item.subText,
        ...(options.includeTestId && item.testId ? [item.testId] : []),
      ]
        .filter(Boolean)
        .join(" ");
      let tier = 0;
      let variant = 0;

      const gptMatch = /^gpt[\s:]*(?:latest|newest|最新)[\s:-]*(.*)$/i.exec(key);
      if (gptMatch) {
        const suffix = gptMatch[1].trim();
        if (!/gpt/i.test(matchText)) continue;
        if (suffix && new RegExp(escapeRegExp(suffix), "i").test(matchText)) {
          variant = 5;
        } else if (
          /quick|fast|mini|instant|nano|lite|クイック|高速|軽量/i.test(matchText)
        ) {
          variant = 1;
        } else if (/think\s*deeper|thinking|reasoning/i.test(matchText)) {
          variant = 2;
        } else if (/\bpro\b/i.test(matchText)) {
          variant = 3;
        } else {
          variant = 4;
        }
      } else if (
        [
          "claude:opus",
          "opus:latest",
          "claude:sonnet",
          "sonnet:latest",
          "claude:haiku",
          "haiku:latest",
          "claude:latest",
        ].includes(key)
      ) {
        if (/\bopus\b/i.test(matchText)) tier = 4;
        else if (/\bsonnet\b/i.test(matchText)) tier = 3;
        else if (/\bhaiku\b/i.test(matchText)) tier = 2;
        else if (/claude|anthropic/i.test(matchText)) tier = 1;
        else tier = 0;

        if (
          !tier ||
          (key.includes("opus") && tier !== 4) ||
          (key.includes("sonnet") && tier !== 3) ||
          (key.includes("haiku") && tier !== 2)
        ) {
          continue;
        }
        if (/quick|fast|mini|instant|クイック/i.test(matchText)) variant = 1;
        else if (/think\s*deeper|thinking|extended/i.test(matchText)) variant = 2;
        else variant = 3;
      } else {
        if (!new RegExp(escapeRegExp(key), "i").test(matchText)) continue;
        tier = label.toLowerCase() === key ? 1 : 0;
      }

      const version = getModelVersionTuple(matchText);
      rows.push({ item, id, tier, version, variant, sortLabel: label });
    }

    rows.sort((a, b) => {
      if (b.tier !== a.tier) return b.tier - a.tier;
      if (b.version !== a.version) return b.version > a.version ? 1 : -1;
      if (b.variant !== a.variant) return b.variant - a.variant;
      return a.sortLabel.localeCompare(b.sortLabel);
    });

    for (const row of rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        out.push(row.item);
      }
    }
  }
  return out;
}

export interface ModelSelectOutcome {
  requested: ModelKey;
  modelUsed: ModelKey;
  selected: boolean;
  label: string;
  identity: string;
  result:
    | "selected"
    | "already_selected"
    | "selected_late"
    | "switcher_not_found"
    | "no_match"
    | "confirm_failed"
    | "menu_error";
  fallbackReason?: "unavailable" | "exhausted";
  cleanupUnconfirmed?: boolean;
  inventory: ModelInventoryItem[];
}

interface MenuSession {
  page: PageTransport;
  clock: Clock;
  origin: string;
  switcherSel: string;
  switcherSels: string[];
  itemSelector?: string;
  personal: boolean;
  startedAt: number;
  deadlineMs: number;
  cancelled: () => boolean;
}

async function modelStep(
  session: MenuSession,
  op: "read" | "open" | "pick" | "enter" | "right" | "escape" | "toggleClose" = "read",
  label = "",
  testId = "",
): Promise<ModelMenuState> {
  if (session.cancelled()) throw new Fault("CANCELLED");
  const elapsed = session.clock.now() - session.startedAt;
  if (elapsed >= session.deadlineMs) {
    throw new Error("model selection timeout");
  }
  const expires = Date.now() + Math.max(500, Math.min(850, session.deadlineMs - elapsed));
  return session.page.call<ModelMenuState>(domModelMenuStep, {
    op,
    label,
    ...(session.personal && testId ? { testId } : {}),
    ...(session.personal ? { personal: true } : {}),
    expires,
    origin: session.origin,
    surfaceHosts: [...COPILOT_SURFACE_HOSTS],
    sel: session.switcherSel,
    sels: session.switcherSels,
    ...(session.itemSelector ? { itemSelector: session.itemSelector } : {}),
  });
}

async function waitMenuSettled(
  session: MenuSession,
  state: ModelMenuState,
): Promise<ModelMenuState> {
  if (!state.items.length) return state;
  const sigOf = (st: ModelMenuState): string =>
    `${String(st.animating)}|${st.items.map((x) => `${x.label}:${x.disabled ? 1 : 0}`).join(";")}`;
  let cur = state;
  let prevSig = sigOf(cur);
  for (let s = 0; s < 5; s++) {
    if (!cur.animating && s > 0) break;
    await session.clock.sleep(45);
    const next = await modelStep(session, "read");
    if (!next.items.length) return next;
    const nextSig = sigOf(next);
    cur = next;
    if (!cur.animating && nextSig === prevSig) break;
    prevSig = nextSig;
  }
  return cur;
}

async function openModelMenu(
  session: MenuSession,
  branch: string[] = [],
): Promise<ModelMenuState> {
  let state = await modelStep(session, "read");
  if (!state.open || !state.items.length) {
    await modelStep(session, "open");
    for (let i = 0; i < 8; i++) {
      state = await modelStep(session, "read");
      if (state.items.length) break;
      await session.clock.sleep(50);
    }
  }
  state = await waitMenuSettled(session, state);
  for (const trigger of branch) {
    if (!trigger) continue;
    const before = new Set(state.items.map((x) => x.label));
    await modelStep(session, "pick", trigger);
    for (let i = 0; i < 8; i++) {
      state = await modelStep(session, "read");
      if (state.items.some((x) => !before.has(x.label))) break;
      if (i === 3) await modelStep(session, "right", trigger);
      await session.clock.sleep(50);
    }
    state = await waitMenuSettled(session, state);
  }
  return state;
}

async function closeModelMenu(session: MenuSession): Promise<ModelMenuState> {
  for (let i = 0; i < 5; i++) {
    const st = await modelStep(session, "read");
    if (!st.open) return st;
    await modelStep(session, i === 3 ? "toggleClose" : "escape");
    await session.clock.sleep(45);
  }
  const st = await modelStep(session, "read");
  if (st.open) throw new Error("model menu close unconfirmed");
  return st;
}

/**
 * Select-AllinCopilotModel 忠実移植：
 * メニューを探索して候補を選択・検証し、選べない場合は auto へフォールバックする。
 */
export async function selectCopilotModel(deps: {
  page: PageTransport;
  origin: string;
  modelKey: ModelKey;
  modelsConfig: ModelsConfig;
  tracker: ModelExhaustionTracker;
  clock: Clock;
  cancelled: () => boolean;
  accountKind?: AccountKind;
}): Promise<ModelSelectOutcome> {
  const { page, origin, modelKey, modelsConfig, tracker, clock, cancelled } = deps;
  const isPersonal = deps.accountKind === "personal";
  const switcherSels =
    modelsConfig.switcherSelectors.length > 0
      ? modelsConfig.switcherSelectors
      : ["#gptModeSwitcher"];
  const switcherSel = switcherSels[0];
  const autoRe = new RegExp(modelsConfig.autoLabelPattern, "i");
  const specs = modelsConfig.models[modelKey].candidates;
  const wantAuto = modelKey === "auto";
  const keyAlreadyExhausted = !wantAuto && !isPersonal && tracker.isKeyExhausted(modelKey);

  const session: MenuSession = {
    page,
    clock,
    origin,
    switcherSel,
    switcherSels,
    itemSelector: isPersonal ? modelsConfig.personal.itemSelector : undefined,
    personal: isPersonal,
    startedAt: clock.now(),
    deadlineMs: 7000,
    cancelled,
  };

  const labelMatchOpts = isPersonal ? { allowSpacePrefix: true } : undefined;
  const matchesItem = (
    x: { label: string; testId?: string },
    cand: { label: string; testId?: string },
  ): boolean =>
    isPersonal
      ? (Boolean(cand.testId) && x.testId === cand.testId) || x.label === cand.label
      : x.label === cand.label;

  const inventory: ModelInventoryItem[] = [];
  let touched = false;
  let pendingCandidate: ModelInventoryItem | null = null;
  let autoItem: ModelInventoryItem | undefined;

  const outcome: ModelSelectOutcome = {
    requested: modelKey,
    modelUsed: wantAuto || keyAlreadyExhausted || isPersonal ? "auto" : modelKey,
    selected: false,
    label: "",
    identity: "",
    result: "no_match",
    fallbackReason: keyAlreadyExhausted
      ? "exhausted"
      : isPersonal && !wantAuto
        ? "unavailable"
        : undefined,
    inventory,
  };

  try {
    const initial = await modelStep(session, "read");
    if (!initial.present) {
      outcome.result = "switcher_not_found";
      outcome.modelUsed = "auto";
      if (!wantAuto && !outcome.fallbackReason) {
        outcome.fallbackReason = "unavailable";
      }
      return outcome;
    }

    touched = true;
    const top = await openModelMenu(session);
    const menus: Array<{ path: string[]; ancestors: string[] }> = [
      { path: [], ancestors: [] },
    ];
    let exploredTriggers = 0;

    while (menus.length > 0) {
      const menu = menus.shift()!;
      let state = top;
      if (menu.path.length > 0) {
        await closeModelMenu(session);
        state = await openModelMenu(session, menu.path);
      }
      const visibleLabels = state.items.map((x) => x.label);
      for (const item of state.items) {
        if (!item.label || menu.ancestors.includes(item.label)) continue;
        if (item.trigger && !isPersonal) {
          const trigHint = `${item.label} ${item.subText} ${item.testId}`;
          if (
            !item.disabled &&
            menu.path.length < 2 &&
            exploredTriggers < 6 &&
            (/Claude|Anthropic|GPT|OpenAI|モデル|model|その他|more|other/i.test(trigHint) ||
              exploredTriggers < 3)
          ) {
            exploredTriggers++;
            menus.push({
              path: [...menu.path, item.label],
              ancestors: [...menu.ancestors, ...visibleLabels],
            });
          }
        } else {
          inventory.push({
            label: item.label,
            subText: item.subText,
            ...(isPersonal ? { testId: item.testId } : {}),
            disabled: item.disabled,
            checked: item.checked,
            branch: menu.path,
          });
        }
      }
    }

    if (isPersonal && modelsConfig.personal.allowedTestIds.length > 0) {
      const allowed = new Set(modelsConfig.personal.allowedTestIds);
      const matched = inventory.filter((x) => Boolean(x.testId && allowed.has(x.testId)));
      if (matched.length > 0) {
        inventory.length = 0;
        inventory.push(...matched);
      }
    }

    autoItem =
      (isPersonal
        ? inventory.find(
            (x) => !x.disabled && x.testId === modelsConfig.personal.autoTestId,
          )
        : undefined) ?? inventory.find((x) => !x.disabled && autoRe.test(x.label));
    const forceAutoNow = wantAuto || keyAlreadyExhausted || isPersonal;
    let candidates: ModelInventoryItem[] = forceAutoNow
      ? autoItem
        ? [autoItem]
        : []
      : selectModelCandidates(inventory, specs, tracker);

    if (!forceAutoNow && candidates.length === 0) {
      const anyMatching = selectModelCandidates(inventory, specs, tracker, {
        includeExhausted: true,
        includeDisabled: true,
      });
      const anyExhausted = anyMatching.some((x) => tracker.isItemExhausted(x, inventory));
      outcome.fallbackReason = anyExhausted ? "exhausted" : "unavailable";
      outcome.modelUsed = "auto";
      candidates = autoItem ? [autoItem] : [];
    }

    for (const candidate of candidates) {
      const label = candidate.label;
      const testId = isPersonal ? (candidate.testId ?? "") : "";
      const candId = getModelIdentity(candidate);
      let live = await modelStep(session, "read");
      if (!live.items.some((x) => matchesItem(x, candidate))) {
        await closeModelMenu(session);
        live = await openModelMenu(session, candidate.branch);
      }
      const hit: ModelMenuItem | undefined = live.items.find((x) =>
        matchesItem(x, candidate),
      );
      if (!hit || hit.disabled) continue;

      let confirmed =
        hit.checked ||
        ((candidate.branch.length === 0 || /gpt|claude|opus|sonnet|haiku/i.test(label)) &&
          matchModelLabel(live.current, label, inventory, labelMatchOpts));

      let pickedResult: "already_selected" | "selected" = "already_selected";
      if (!confirmed) {
        pendingCandidate = candidate;
        await modelStep(session, "pick", label, testId);
        for (let i = 0; i < 6; i++) {
          live = await modelStep(session, "read");
          const matchCur =
            matchModelLabel(live.current, label, inventory, labelMatchOpts) ||
            (candidate.branch.length > 0 &&
              matchModelLabel(live.current, candId, inventory, labelMatchOpts));
          if (i === 2 && !live.open && !matchCur) {
            live = await openModelMenu(session, candidate.branch);
          }
          const same = live.items.filter((x) => matchesItem(x, candidate));
          confirmed =
            (matchCur || same.some((x) => x.checked)) && !same.some((x) => x.disabled);
          if (confirmed) break;
          if (i === 3 && same.length > 0 && !same[0].disabled) {
            await modelStep(session, "enter", label, testId);
          }
          await clock.sleep(60);
        }
        if (!confirmed) {
          pendingCandidate = null;
          outcome.result = "confirm_failed";
          continue;
        }
        pickedResult = "selected";
      }

      pendingCandidate = null;
      outcome.result = pickedResult;
      outcome.label = label;
      outcome.identity = candId;
      const isAutoSelected =
        Boolean(autoItem && matchesItem(candidate, autoItem)) || autoRe.test(label);
      outcome.selected = !isAutoSelected;
      outcome.modelUsed = isAutoSelected ? "auto" : modelKey;
      break;
    }

    // 指定候補の確認に失敗した場合は auto への切替を試みる
    if (
      !wantAuto &&
      outcome.result !== "selected" &&
      outcome.result !== "already_selected"
    ) {
      outcome.modelUsed = "auto";
      if (!outcome.fallbackReason) outcome.fallbackReason = "unavailable";
      if (autoItem && !candidates.includes(autoItem)) {
        try {
          let live = await modelStep(session, "read");
          if (!live.items.some((x) => matchesItem(x, autoItem!))) {
            await closeModelMenu(session);
            live = await openModelMenu(session, autoItem.branch);
          }
          await modelStep(
            session,
            "pick",
            autoItem.label,
            isPersonal ? (autoItem.testId ?? "") : "",
          );
          outcome.label = autoItem.label;
          outcome.identity = getModelIdentity(autoItem);
          outcome.selected = false;
        } catch {
          // ignore secondary fallback error
        }
      }
    }
  } catch (err) {
    if (err instanceof Fault && err.code === "CANCELLED") throw err;
    outcome.result = "menu_error";
    if (!wantAuto) {
      outcome.modelUsed = "auto";
      if (!outcome.fallbackReason) outcome.fallbackReason = "unavailable";
    }
  } finally {
    if (touched) {
      let closedState: ModelMenuState | null = null;
      session.deadlineMs = clock.now() - session.startedAt + 1300;
      try {
        closedState = await closeModelMenu(session);
      } catch {
        try {
          for (const type of ["keyDown", "keyUp"]) {
            await page.command("Input.dispatchKeyEvent", {
              type,
              key: "Escape",
              code: "Escape",
              windowsVirtualKeyCode: 27,
            });
          }
          closedState = await closeModelMenu(session);
        } catch {
          outcome.cleanupUnconfirmed = true;
        }
      }
      if (pendingCandidate && !outcome.label && closedState?.current) {
        const pl = pendingCandidate.label;
        const pid = getModelIdentity(pendingCandidate);
        if (
          matchModelLabel(closedState.current, pl, inventory, labelMatchOpts) ||
          matchModelLabel(closedState.current, pid, inventory, labelMatchOpts)
        ) {
          outcome.label = pl;
          outcome.identity = pid;
          const isAutoSelected =
            Boolean(autoItem && matchesItem(pendingCandidate, autoItem)) || autoRe.test(pl);
          outcome.selected = !isAutoSelected;
          outcome.modelUsed = isAutoSelected ? "auto" : modelKey;
          outcome.result = "selected_late";
        }
      }
    }
  }

  return outcome;
}
