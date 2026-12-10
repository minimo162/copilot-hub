/**
 * ページ内で Runtime.callFunctionOn により実行される自己完結関数群。
 * 各関数は外部クロージャ・モジュール変数・import を一切参照してはならない。
 * 文字列連結による Runtime.evaluate は禁止（CONTRACT §0・§9-10）。
 */

export interface ScreenStateArgs {
  inputSelectors: string[];
  fileSelectors: string[];
  modeSelectors: string[];
  accountSelectors: string[];
  accountPersonalSelectors?: string[];
  accountKind?: "work" | "personal";
  modelSwitcherSelectors?: string[];
  surfaceHosts?: readonly string[];
  copilotUrl: string;
  homePathRegex: string;
  account: string;
}

export interface ScreenStateResult {
  ready: boolean;
  originMatches: boolean;
  inputVisible: boolean;
  sendExists: boolean;
  attachExists: boolean;
  attachButtonExists: boolean;
  modelSwitcherExists: boolean;
  surface: "chat" | "home" | "unknown";
  homeComposer: boolean;
  selector: string;
  signinRequired: boolean;
  accountStatus: "skip" | "ok" | "pending" | "mismatch" | "ambiguous";
  workModeOk: boolean;
  workModeAmbiguous: boolean;
  url: string;
  title: string;
  readyState?: string;
}

/** Get-KoseiCopilotScreenState + AllinTurn $AllinDomEdits + アカウント/職場モード照合 */
export function domReadScreenState(args: ScreenStateArgs): ScreenStateResult {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    try {
      const elWithCv = e as HTMLElement & {
        checkVisibility?: (o: { visibilityProperty: boolean }) => boolean;
      };
      if (typeof elWithCv.checkVisibility === "function") {
        return elWithCv.checkVisibility({ visibilityProperty: true });
      }
    } catch {
      // ignore
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // cross-origin iframe
    }
  }
  let input: { s: string; el: HTMLElement } | null = null;
  for (const d of docs) {
    for (const s of args.inputSelectors) {
      let el: Element | null = null;
      try {
        el = d.querySelector(s);
      } catch {
        // invalid selector
      }
      if (visible(el)) {
        input = { s, el };
        break;
      }
    }
    if (input) break;
  }
  const buttons = docs
    .flatMap((d) => Array.from(d.querySelectorAll('button,a,[role="button"],[tabindex]')))
    .filter(visible);
  const sendButton = buttons.find((el) => {
    const label = (
      el.getAttribute("aria-label") ||
      el.getAttribute("title") ||
      el.textContent ||
      ""
    ).trim();
    const disabled =
      (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true";
    return (
      /^(送信|send)$|送信|send/i.test(label) &&
      !/フィードバック|feedback/i.test(label) &&
      !disabled
    );
  });
  let attachElement: Element | null = null;
  for (const d of docs) {
    for (const s of args.fileSelectors) {
      try {
        const e = d.querySelector(s);
        if (e) {
          attachElement = e;
          break;
        }
      } catch {
        // invalid selector
      }
    }
    if (attachElement) break;
  }
  const switcherSels =
    args.modelSwitcherSelectors && args.modelSwitcherSelectors.length > 0
      ? args.modelSwitcherSelectors
      : ["#gptModeSwitcher"];
  let modelSwitcher: Element | null = null;
  for (const d of docs) {
    for (const s of switcherSels) {
      try {
        modelSwitcher = d.querySelector(s);
      } catch {
        modelSwitcher = null;
      }
      if (modelSwitcher) break;
    }
    if (modelSwitcher) break;
  }
  const attachButton = buttons.find((el) =>
    /添付|attach|ファイルを追加|add file/i.test(
      (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").trim(),
    ),
  );
  const signIn = buttons.find((el) =>
    /sign\s*in|log\s*in|サインイン|ログイン/i.test(
      (
        el.innerText ||
        el.textContent ||
        el.getAttribute("aria-label") ||
        el.getAttribute("title") ||
        ""
      ).trim(),
    ),
  );
  const url = String(location.href || "");
  const title = String(document.title || "");
  const readyState =
    typeof document.readyState === "string" && document.readyState
      ? document.readyState
      : "complete";
  const urlUnloaded = !url || /^(about:|edge:\/\/|chrome:\/\/)/i.test(url);
  const surface: "chat" | "home" | "unknown" =
    /\/conversation\//i.test(url) || /チャット|chat/i.test(title)
      ? "chat"
      : /copilot/i.test(title)
        ? "home"
        : "unknown";
  let cfg: URL | null = null;
  try {
    cfg = new URL(args.copilotUrl);
  } catch {
    // invalid url
  }
  const surfaceHosts = args.surfaceHosts ?? [];
  const originMatches = Boolean(
    cfg &&
      location.origin !== "null" &&
      cfg.origin !== "null" &&
      (location.origin === cfg.origin ||
        (location.protocol === "https:" &&
          cfg.protocol === "https:" &&
          location.port === "" &&
          cfg.port === "" &&
          surfaceHosts.includes(location.hostname) &&
          surfaceHosts.includes(cfg.hostname))),
  );
  let onHomePath = false;
  try {
    onHomePath = Boolean(
      originMatches &&
        new RegExp(args.homePathRegex || "^/(home|chat)/?$", "i").test(location.pathname),
    );
  } catch {
    // invalid regex
  }
  const homeComposer = surface !== "chat" && onHomePath && Boolean(input);
  const composerReady =
    !urlUnloaded &&
    originMatches &&
    Boolean(input) &&
    Boolean(sendButton || attachElement || attachButton) &&
    (surface === "chat" || homeComposer);
  const rawSigninRequired = /(?:login|signin|sign-in|auth)/i.test(url) || (!input && Boolean(signIn));
  const signinRequired =
    !urlUnloaded && !composerReady && !(onHomePath && !signIn) && rawSigninRequired;

  const isPersonal = args.accountKind === "personal";

  // アカウント照合（settings.account が指定されている場合）
  let accountStatus: "skip" | "ok" | "pending" | "mismatch" | "ambiguous" = "skip";
  if (args.account.trim()) {
    let matchedAcc: HTMLElement[] = [];
    for (const s of args.accountSelectors) {
      let found: HTMLElement[] = [];
      try {
        found = Array.from(document.querySelectorAll(s)).filter(visible);
      } catch {
        // invalid selector
      }
      if (found.length) {
        matchedAcc = found;
        break;
      }
    }
    let emailFound = false;
    if (matchedAcc.length > 1) {
      accountStatus = "ambiguous";
      emailFound = true;
    } else if (matchedAcc.length === 1) {
      const id = matchedAcc[0];
      const raw =
        id.getAttribute("data-account-email") ??
        id.getAttribute("title")?.match(/\S+@\S+/)?.[0] ??
        id.getAttribute("aria-label") ??
        id.innerText ??
        id.textContent ??
        "";
      const emails = raw.match(/[^\s<>()「」、,;:]+@[^\s<>()「」、,;:]+/g) ?? [];
      if (emails.length > 0) {
        emailFound = true;
        if (
          emails.length === 1 &&
          emails[0].toLowerCase() === args.account.trim().toLowerCase()
        ) {
          accountStatus = "ok";
        } else {
          accountStatus = "mismatch";
        }
      }
    }
    if (!emailFound) {
      if (isPersonal) {
        let personalMatched = false;
        for (const s of args.accountPersonalSelectors ?? []) {
          try {
            if (Array.from(document.querySelectorAll(s)).some(visible)) {
              personalMatched = true;
              break;
            }
          } catch {
            // invalid selector
          }
        }
        accountStatus = personalMatched ? "ok" : "pending";
      } else {
        // 現行の職場 Copilot（/home）は画面にメールを出さない（「氏名, 職場アカウント」だけ）。
        // ページが持つサインイン中の UPN を読み取り専用で照合する（クリックで画面を変えない）。
        const auth = (window as unknown as {
          nestedAppAuthService?: {
            identity?: { userPrincipalName?: unknown; loginHint?: unknown };
            user?: { profile?: { upn?: unknown } };
          };
        }).nestedAppAuthService;
        const upn = [
          auth?.identity?.userPrincipalName,
          auth?.user?.profile?.upn,
          auth?.identity?.loginHint,
        ].find((v): v is string => typeof v === "string" && v.includes("@"));
        if (upn) {
          accountStatus =
            upn.trim().toLowerCase() === args.account.trim().toLowerCase() ? "ok" : "mismatch";
        } else {
          accountStatus = "pending";
        }
      }
    }
  }

  // 職場モード照合（personal モード時はスキップ。work モードでは従来どおり照合）
  let workModeOk = true;
  let workModeAmbiguous = false;
  if (!isPersonal && args.modeSelectors.length > 0) {
    let matchedMode: HTMLElement[] = [];
    for (const s of args.modeSelectors) {
      let found: HTMLElement[] = [];
      try {
        found = Array.from(document.querySelectorAll(s)).filter(visible);
      } catch {
        // invalid selector
      }
      if (found.length) {
        matchedMode = found;
        break;
      }
    }
    workModeAmbiguous = matchedMode.length > 1;
    workModeOk = matchedMode.length === 1;
  }

  return {
    ready: composerReady,
    originMatches,
    inputVisible: Boolean(input),
    sendExists: Boolean(sendButton),
    attachExists: Boolean(attachElement),
    attachButtonExists: Boolean(attachButton),
    modelSwitcherExists: Boolean(modelSwitcher),
    surface,
    homeComposer,
    selector: input ? input.s : "",
    signinRequired,
    accountStatus,
    workModeOk,
    workModeAmbiguous,
    url,
    title,
    readyState,
  };
}

export interface FreshProbeArgs {
  inputSelectors: string[];
  itemSelectors: string[];
  userSelector: string;
  copilotUrl: string;
  homePathRegex: string;
  surfaceHosts?: readonly string[];
}

export interface FreshProbeResult {
  url: string;
  path: string;
  home: boolean;
  users: number;
  editorLen: number;
  chips: number;
  tempChat: boolean;
  tempLabel: string;
  tempToggles: number;
}

/** Get-AllinFreshProbe + Get-AllinTempChatJs 忠実移植 */
export function domReadFreshProbe(args: FreshProbeArgs): FreshProbeResult {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    try {
      const elWithCv = e as HTMLElement & {
        checkVisibility?: (o: { visibilityProperty: boolean }) => boolean;
      };
      if (typeof elWithCv.checkVisibility === "function") {
        return elWithCv.checkVisibility({ visibilityProperty: true });
      }
    } catch {
      // ignore
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  const rx = /一時的なチャット|一時チャット|temporary chat/i;
  const vis = (e: Element): boolean => {
    try {
      const w = e.ownerDocument.defaultView;
      if (!w) return true;
      const cs = w.getComputedStyle(e);
      return cs.display !== "none" && cs.visibility !== "hidden";
    } catch {
      return true;
    }
  };
  const lab = (e: Element): string =>
    (
      (e.getAttribute("aria-label") || "") +
      " " +
      (e.getAttribute("title") || "") +
      " " +
      (e.textContent || "")
    )
      .replace(/\s+/g, " ")
      .trim();
  const isOn = (e: Element): boolean =>
    ["aria-pressed", "aria-checked", "aria-selected"].some(
      (a) => e.getAttribute(a) === "true",
    );
  const toggleSel =
    'button,[role="button"],[role="switch"],[role="checkbox"],[role="menuitemcheckbox"],[role="tab"],[aria-pressed],[aria-checked]';
  const toggles: Array<{ el: Element; label: string; on: boolean }> = [];
  const banners: string[] = [];
  for (const d of docs) {
    for (const e of Array.from(d.querySelectorAll(toggleSel))) {
      const l = lab(e);
      if (l.length > 120 || !rx.test(l)) continue;
      toggles.push({ el: e, label: l.slice(0, 60), on: isOn(e) });
    }
  }
  const bannerSel =
    '[data-testid*="temporary" i],[data-testid*="tempchat" i],[data-testid*="temp-chat" i],[class*="temporarychat" i],[class*="temporary-chat" i],[class*="tempchat" i],[role="status"],[role="note"],[role="banner"],[role="alert"]';
  for (const d of docs) {
    for (const e of Array.from(d.querySelectorAll(bannerSel))) {
      if (!vis(e) || e.matches(toggleSel)) continue;
      if (toggles.some((t) => e.contains(t.el) || t.el.contains(e))) continue;
      const l = lab(e);
      if (l.length > 200 || !rx.test(l) || /オフ|無効|\boff\b|disabled/i.test(l)) continue;
      banners.push(l.slice(0, 60));
    }
  }
  const pressed = toggles.filter((t) => t.on);
  const tempChat = pressed.length > 0 || banners.length > 0;
  const tempLabel = pressed.length ? pressed[0].label : banners[0] || "";

  let cfg: URL | null = null;
  try {
    cfg = new URL(args.copilotUrl);
  } catch {
    // invalid url
  }
  const surfaceHosts = args.surfaceHosts ?? [];
  const sameSurface = Boolean(
    cfg &&
      location.origin !== "null" &&
      cfg.origin !== "null" &&
      (location.origin === cfg.origin ||
        (location.protocol === "https:" &&
          cfg.protocol === "https:" &&
          location.port === "" &&
          cfg.port === "" &&
          surfaceHosts.includes(location.hostname) &&
          surfaceHosts.includes(cfg.hostname))),
  );
  let home = false;
  try {
    home = Boolean(
      sameSurface &&
        new RegExp(args.homePathRegex || "^/(home|chat)/?$", "i").test(location.pathname),
    );
  } catch {
    // invalid regex
  }
  let editorLen = -1;
  for (const d of docs) {
    for (const s of args.inputSelectors) {
      let e: Element | null = null;
      try {
        e = d.querySelector(s);
      } catch {
        // invalid selector
      }
      if (visible(e)) {
        const raw =
          (e as HTMLTextAreaElement).value ?? e.innerText ?? e.textContent ?? "";
        editorLen = String(raw).replace(/[\s\u200b-\u200f\u2060\ufeff]+/g, "").length;
        break;
      }
    }
    if (editorLen >= 0) break;
  }
  const chips = new Set<Element>();
  for (const d of docs) {
    for (const s of args.itemSelectors) {
      try {
        for (const e of Array.from(d.querySelectorAll(s))) {
          if (visible(e)) chips.add(e);
        }
      } catch {
        // ignore
      }
    }
  }
  const chipList = Array.from(chips);
  const leaf = chipList.filter((e) => !chipList.some((o) => o !== e && e.contains(o)));
  let users = 0;
  for (const d of docs) {
    try {
      users += d.querySelectorAll(args.userSelector).length;
    } catch {
      // ignore
    }
  }
  return {
    url: location.href,
    path: location.pathname,
    home,
    users,
    editorLen,
    chips: leaf.length,
    tempChat,
    tempLabel,
    tempToggles: toggles.length,
  };
}

export interface NewChatClickResult {
  clicked: boolean;
  label: string;
  score: number;
  rejected: Array<{ label: string; why: string }>;
}

/** Get-AllinNewChatClickJs 忠実移植 */
export function domClickNewChat(): NewChatClickResult {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    try {
      const elWithCv = e as HTMLElement & {
        checkVisibility?: (o: { visibilityProperty: boolean }) => boolean;
      };
      if (typeof elWithCv.checkVisibility === "function") {
        return elWithCv.checkVisibility({ visibilityProperty: true });
      }
    } catch {
      // ignore
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  const okRx = /^(新しいチャット|新規チャット|新規|New chat|New conversation)$/i;
  const startRx = /^(新しいチャット|新規チャット|New chat)/i;
  const badRx =
    /一時|temporary|temp\b|incognito|プライベート|private|履歴|history|最近|recent|設定|settings|共有|share|エクスポート|export|ピン|pin|削除|delete/i;
  const clean = (v: string | null | undefined): string =>
    String(v || "")
      .replace(/\s+/g, " ")
      .trim();
  const candidates: Array<{ el: HTMLElement; label: string; score: number }> = [];
  const rejected: Array<{ label: string; why: string }> = [];
  for (const d of docs) {
    for (const b of Array.from(
      d.querySelectorAll('button,[role="button"],a,[role="link"],[role="menuitem"]'),
    )) {
      const aria = clean(b.getAttribute("aria-label"));
      const text = clean(b.textContent);
      const title = clean(b.getAttribute("title"));
      const labels = [aria, text].filter(Boolean);
      if (!labels.length) continue;
      const exact = labels.some((l) => okRx.test(l));
      const starts = labels.some((l) => startRx.test(l));
      if (!exact && !starts) continue;
      const label = aria || text;
      let why = "";
      if ([aria, text, title].some((l) => l && badRx.test(l))) {
        why = "word";
      } else if (b.hasAttribute("aria-pressed") || b.hasAttribute("aria-checked")) {
        why = "toggle";
      } else if (/^(switch|checkbox|menuitemcheckbox)$/i.test(b.getAttribute("role") || "")) {
        why = "toggle";
      } else if (b.hasAttribute("aria-haspopup")) {
        why = "menu";
      } else if (b.closest('[role="tree"],[role="treeitem"],[role="listitem"],[role="option"]')) {
        why = "history";
      } else {
        const href = b.tagName === "A" ? b.getAttribute("href") || "" : "";
        if (href) {
          let path = href;
          try {
            path = new URL(href, location.href).pathname;
          } catch {
            // keep raw href
          }
          if (/\/conversation\//i.test(path) || /\/chat\/[^/?#]+/i.test(path)) {
            why = "conversation-link";
          }
        }
      }
      if (!why && ((b as HTMLButtonElement).disabled || b.getAttribute("aria-disabled") === "true")) {
        why = "disabled";
      }
      if (!why && !visible(b)) {
        why = "hidden";
      }
      if (why) {
        rejected.push({ label: label.slice(0, 40), why });
        continue;
      }
      candidates.push({ el: b as HTMLElement, label, score: exact ? 1000 : 400 });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (best) best.el.click();
  return {
    clicked: Boolean(best),
    label: best ? best.label.slice(0, 80) : "",
    score: best ? best.score : 0,
    rejected: rejected.slice(0, 6),
  };
}

/** Invoke-AllinTempChatOff 忠実移植 */
export function domClickTempChatOff(): { clicked: boolean; label: string } {
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  const rx = /一時的なチャット|一時チャット|temporary chat/i;
  const lab = (e: Element): string =>
    (
      (e.getAttribute("aria-label") || "") +
      " " +
      (e.getAttribute("title") || "") +
      " " +
      (e.textContent || "")
    )
      .replace(/\s+/g, " ")
      .trim();
  const isOn = (e: Element): boolean =>
    ["aria-pressed", "aria-checked", "aria-selected"].some(
      (a) => e.getAttribute(a) === "true",
    );
  const toggleSel =
    'button,[role="button"],[role="switch"],[role="checkbox"],[role="menuitemcheckbox"],[role="tab"],[aria-pressed],[aria-checked]';
  for (const d of docs) {
    for (const e of Array.from(d.querySelectorAll(toggleSel))) {
      const l = lab(e);
      if (l.length > 120 || !rx.test(l)) continue;
      if (isOn(e)) {
        (e as HTMLElement).click();
        return { clicked: true, label: l.slice(0, 60) };
      }
    }
  }
  return { clicked: false, label: "" };
}

/** Invoke-KoseiFocusChatInput 忠実移植 */
export function domFocusChatInput(inputSelectors: string[]): { ok: boolean; sel: string } {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  for (const d of docs) {
    for (const s of inputSelectors) {
      let el: Element | null = null;
      try {
        el = d.querySelector(s);
      } catch {
        // invalid selector
      }
      if (visible(el)) {
        el.focus();
        return { ok: true, sel: s };
      }
    }
  }
  return { ok: false, sel: "" };
}

/** Set-AllinEditorCaret 忠実移植 */
export function domSetEditorCaret(inputSelectors: string[]): {
  ok: boolean;
  moved: boolean;
  was?: string;
  sel?: string;
} {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  for (const d of docs) {
    for (const s of inputSelectors) {
      let el: Element | null = null;
      try {
        el = d.querySelector(s);
      } catch {
        // invalid selector
      }
      if (!visible(el)) continue;
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        el.focus();
        return { ok: true, moved: false, sel: s };
      }
      const w = d.defaultView;
      const sel = w?.getSelection ? w.getSelection() : null;
      const inside = (n: Node | null): boolean => Boolean(n && (n === el || el.contains(n)));
      if (
        d.activeElement === el &&
        sel &&
        sel.rangeCount > 0 &&
        inside(sel.anchorNode) &&
        inside(sel.focusNode)
      ) {
        return { ok: true, moved: false, sel: s };
      }
      const was =
        !sel || sel.rangeCount === 0 || !sel.anchorNode
          ? "none"
          : inside(sel.anchorNode)
            ? "inside"
            : "outside";
      el.focus();
      if (sel && d.createRange) {
        const r = d.createRange();
        r.selectNodeContents(el);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
        return { ok: inside(sel.anchorNode), moved: true, was, sel: s };
      }
      return { ok: true, moved: true, was, sel: s };
    }
  }
  return { ok: false, moved: false };
}

/** Set-AllinEditorCaretEnd 忠実移植 */
export function domSetEditorCaretEnd(inputSelectors: string[]): { ok: boolean; sel?: string } {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  for (const d of docs) {
    for (const s of inputSelectors) {
      let el: Element | null = null;
      try {
        el = d.querySelector(s);
      } catch {
        // invalid selector
      }
      if (!visible(el)) continue;
      el.focus();
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        const inputEl = el as HTMLTextAreaElement;
        const n = (inputEl.value || "").length;
        if (typeof inputEl.setSelectionRange === "function") {
          inputEl.setSelectionRange(n, n);
        }
        return { ok: true, sel: s };
      }
      const w = d.defaultView;
      const sel = w?.getSelection ? w.getSelection() : null;
      if (sel && d.createRange) {
        const r = d.createRange();
        r.selectNodeContents(el);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
        return {
          ok: Boolean(sel.anchorNode && (sel.anchorNode === el || el.contains(sel.anchorNode))),
          sel: s,
        };
      }
      return { ok: true, sel: s };
    }
  }
  return { ok: false };
}

/** Get-AllinChatInputText 忠実移植 */
export function domReadChatInput(inputSelectors: string[]): { found: boolean; text: string } {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  for (const d of docs) {
    for (const s of inputSelectors) {
      let el: Element | null = null;
      try {
        el = d.querySelector(s);
      } catch {
        // invalid selector
      }
      if (!visible(el)) continue;
      const text =
        (el as HTMLTextAreaElement).value ?? el.innerText ?? el.textContent ?? "";
      return { found: true, text: String(text) };
    }
  }
  return { found: false, text: "" };
}

export interface ClickSendResult {
  clicked: boolean;
  originMismatch?: boolean;
  label: string;
  candidates: Array<{ label: string; score: number; reasons: string[] }>;
}

/** Invoke-KoseiClickSend + AllinTurn フィードバック|feedback 除外 忠実移植 */
export function domClickSend(
  configuredUrl: string,
  surfaceHosts: readonly string[] = [],
): ClickSendResult {
  try {
    const want = new URL(configuredUrl);
    const sameSurface =
      location.origin !== "null" &&
      want.origin !== "null" &&
      (location.origin === want.origin ||
        (location.protocol === "https:" &&
          want.protocol === "https:" &&
          location.port === "" &&
          want.port === "" &&
          surfaceHosts.includes(location.hostname) &&
          surfaceHosts.includes(want.hostname)));
    if (!sameSurface) {
      return { clicked: false, originMismatch: true, label: "", candidates: [] };
    }
  } catch {
    return { clicked: false, originMismatch: true, label: "", candidates: [] };
  }
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    try {
      const elWithCv = e as HTMLElement & {
        checkVisibility?: (o: { visibilityProperty: boolean }) => boolean;
      };
      if (typeof elWithCv.checkVisibility === "function") {
        return elWithCv.checkVisibility({ visibilityProperty: true });
      }
    } catch {
      // ignore
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  const buttons = docs.flatMap((d) =>
    Array.from(d.querySelectorAll('button, [role="button"]')),
  );
  const candidates: Array<{ label: string; score: number; reasons: string[] }> = [];
  const clickable: Array<{ el: HTMLElement; label: string; score: number }> = [];
  const exclude =
    /stop|cancel|停止|キャンセル|regenerate|再生成|attach|添付|microphone|voice|ボイス|音声|マイク|new chat|新しいチャット|clear|クリア|close|閉じる|search|検索|library|ライブラリ|file|ファイル|mail|メール|contact|連絡先|meeting|会議|delete|削除|フィードバック|feedback/;
  for (const b of buttons) {
    const label = (
      b.getAttribute("aria-label") ||
      b.getAttribute("title") ||
      b.textContent ||
      ""
    ).trim();
    if (!label) continue;
    const lower = label.toLowerCase();
    let score = 0;
    if (/^(送信|send)$/i.test(label)) score += 1000;
    else if (/送信|send/i.test(lower)) score += 400;
    if (score <= 0) continue;
    const reasons: string[] = [];
    if (exclude.test(lower)) reasons.push("non-send-control");
    if ((b as HTMLButtonElement).disabled || b.getAttribute("aria-disabled") === "true") {
      reasons.push("disabled");
    }
    if (!visible(b)) reasons.push("hidden");
    candidates.push({ label: label.slice(0, 80), score, reasons });
    if (reasons.length === 0) {
      clickable.push({ el: b as HTMLElement, label: label.slice(0, 80), score });
    }
  }
  clickable.sort((a, c) => c.score - a.score);
  if (clickable.length > 0) {
    clickable[0].el.click();
    return {
      clicked: true,
      label: clickable[0].label,
      candidates: candidates.slice(0, 6),
    };
  }
  return { clicked: false, label: "", candidates: candidates.slice(0, 6) };
}

/** Invoke-KoseiClickStop + stopSelectors 忠実移植 */
export function domClickStop(stopSelectors: string[]): { clicked: boolean; label: string } {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  for (const d of docs) {
    for (const s of stopSelectors) {
      try {
        for (const el of Array.from(d.querySelectorAll(s))) {
          if (!(el as HTMLButtonElement).disabled && visible(el)) {
            const label = (
              el.getAttribute("aria-label") ||
              el.getAttribute("title") ||
              el.textContent ||
              ""
            ).trim();
            el.click();
            return { clicked: true, label: label.slice(0, 80) };
          }
        }
      } catch {
        // selector unsupported (e.g. :has in linkedom)
      }
    }
  }
  const buttons = docs.flatMap((d) =>
    Array.from(d.querySelectorAll('button, [role="button"]')),
  );
  for (const b of buttons) {
    const label = (
      b.getAttribute("aria-label") ||
      b.getAttribute("title") ||
      b.textContent ||
      ""
    ).trim();
    if (!label || !/停止|stop/i.test(label)) continue;
    if ((b as HTMLButtonElement).disabled || !visible(b)) continue;
    b.click();
    return { clicked: true, label: label.slice(0, 80) };
  }
  return { clicked: false, label: "" };
}

export interface ReplyInfoArgs {
  answerSelectors: string[];
  userSelector: string;
  noticeSelector: string;
  copySelectors: string[];
  stopSelectors: string[];
  conversationSelectors: string[];
  limitPattern: string;
  busyPattern: string;
  modelBannerPattern: string;
  copilotErrorPattern: string;
  progressPattern: string;
}

export interface ReplyInfoResult {
  panels: number;
  progress: number;
  progressLabel: string;
  activityLen: number;
  activity: string;
  text: string;
  answerHtml: string;
  copyReady: boolean;
  count: number;
  codes: string[];
  limit: string | null;
  busy: string | null;
  limitIn: "reply" | "page" | null;
  busyIn: "reply" | "page" | null;
  url: string;
  conversation: string;
  banner: string | null;
  bannerText: string;
  error: string | null;
  errorText: string;
  users: number;
  generating: boolean;
  stopVisible: boolean;
  streamingVisible: boolean;
}

/**
 * Get-AllinReplyInfo + Test-KoseiCopilotGenerating + copyReady/answerHtml/conversation 忠実移植。
 * cot-...-activity-panel・コーディングと実行・Ns 間の推論を進捗として検知する。
 */
export function domReadReplyInfo(args: ReplyInfoArgs): ReplyInfoResult {
  const sels = args.answerSelectors.length
    ? args.answerSelectors
    : [
        '[data-testid="markdown-reply"]',
        '[data-content="ai-message"]',
        '[class*="ai-message" i]',
        '[role="article"][data-author="assistant"], [role="article"][aria-label*="Copilot" i]',
        '[data-message-author-role="assistant"]',
      ];
  const panelKeywords = [
    "reasoning",
    "thinking",
    "thought",
    "tool-call",
    "tool-output",
    "tool-execution",
    "code-execution",
    "activity-panel",
  ];
  const panelParts: string[] = [];
  for (const k of panelKeywords) {
    for (const a of ["data-testid", "data-content", "aria-label", "id", "class"]) {
      panelParts.push("[" + a + '*="' + k + '" i]');
    }
  }
  panelParts.push(
    '[aria-label*="思考"]',
    '[aria-label*="推論"]',
    '[aria-label*="ツール実行"]',
  );
  const panelSel = panelParts.join(",");
  const userSelector = args.userSelector;
  const protectedRoots = [
    ...sels,
    userSelector,
    "#m365-chat-editor-target-element",
    "textarea",
    "input",
    '[role="textbox"]',
    '[contenteditable="true"]',
  ].join(",");

  const safeQueryAll = (root: ParentNode, sel: string): Element[] => {
    try {
      return Array.from(root.querySelectorAll(sel));
    } catch {
      return [];
    }
  };
  const safeMatches = (el: Element, sel: string): boolean => {
    try {
      return el.matches(sel);
    } catch {
      return false;
    }
  };
  const safeClosest = (el: Element, sel: string): Element | null => {
    try {
      return el.closest(sel);
    } catch {
      return null;
    }
  };
  const shown = (e: Element): boolean => {
    try {
      const w = e.ownerDocument.defaultView;
      if (!w) return true;
      for (let a: Element | null = e; a && a.nodeType === 1; a = a.parentElement) {
        const cs = w.getComputedStyle(a);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
      }
      return true;
    } catch {
      return true;
    }
  };
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };

  const POS_FOLLOWING =
    (typeof Node !== "undefined" && Node.DOCUMENT_POSITION_FOLLOWING) || 4;
  const POS_PRECEDING =
    (typeof Node !== "undefined" && Node.DOCUMENT_POSITION_PRECEDING) || 2;
  const TYPE_TEXT = (typeof Node !== "undefined" && Node.TEXT_NODE) || 3;

  const panels = safeQueryAll(document, panelSel).filter(
    (n) => !safeMatches(n, protectedRoots) && !safeQueryAll(n, protectedRoots).length,
  );
  const inPanel = (n: Node | null): boolean => Boolean(n && panels.some((p) => p.contains(n)));
  const allUsers = safeQueryAll(document, userSelector);
  const user = allUsers[allUsers.length - 1];
  const active = panels.filter(
    (n) =>
      shown(n) &&
      !inPanel(n.parentElement) &&
      (!user || Boolean(user.compareDocumentPosition(n) & POS_FOLLOWING)),
  );

  const progressRx = new RegExp(
    args.progressPattern ||
      "コーディングと実行|コードを実行|\\d+\\s*[ms秒分]\\s*間の推論|間の推論|推論しています|分析(?:中|しています)?|Coding and executing|Reasoned for|Reasoning|Thinking|Analy[sz]ing",
    "i",
  );
  const chromeSel =
    'nav,header,footer,aside,[role="navigation"],[role="banner"],[role="contentinfo"],[role="complementary"],[role="dialog"],[role="menu"],[role="toolbar"],.fai-AttachmentList,[data-overflow-item],[class*="Attachment" i]';
  const editorEl = document.querySelector(
    '#m365-chat-editor-target-element,[data-lexical-editor="true"],[role="textbox"][contenteditable="true"],textarea',
  );
  const placed = (n: Element): boolean => {
    if (!user) return false;
    if (!(user.compareDocumentPosition(n) & POS_FOLLOWING)) return false;
    if (editorEl && !(editorEl.compareDocumentPosition(n) & POS_PRECEDING)) {
      return false;
    }
    if (
      safeClosest(n, chromeSel) ||
      safeClosest(n, protectedRoots) ||
      safeQueryAll(n, protectedRoots).length
    ) {
      return false;
    }
    return !panels.some((p) => p.contains(n) || n.contains(p));
  };
  const ownText = (n: Element): string => (n.textContent || "").replace(/\s+/g, " ").trim();
  const progressCands: Element[] = [];
  if (user) {
    for (const n of Array.from(
      document.querySelectorAll(
        '[role="status"],details,summary,[aria-busy="true"],[role="progressbar"],div,span,p,button',
      ),
    )) {
      if (!placed(n)) continue;
      const t = ownText(n);
      const tagged = safeMatches(
        n,
        '[role="status"],details,summary,[aria-busy="true"],[role="progressbar"]',
      );
      if (
        tagged
          ? !t && !safeMatches(n, '[aria-busy="true"],[role="progressbar"]')
          : !t || t.length > 80 || !progressRx.test(t)
      ) {
        continue;
      }
      if (shown(n)) progressCands.push(n);
    }
  }
  const progress = progressCands.filter(
    (n) => !progressCands.some((o) => o !== n && n.contains(o)),
  );
  const activityText = active
    .map((n) => n.textContent || "")
    .concat(progress.map(ownText))
    .join("\n")
    .replace(/\d+(?::\d+)+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:時間|分|秒|[hms](?![a-z]))/gi, "#");
  let hash = 2166136261;
  for (let i = 0; i < activityText.length; i++) {
    hash = Math.imul(hash ^ activityText.charCodeAt(i), 16777619);
  }

  let progressLabel = "";
  if (progress.length > 0) {
    progressLabel = ownText(progress[progress.length - 1]).slice(0, 80);
  } else if (active.length > 0) {
    const p = active[active.length - 1];
    progressLabel = (
      p.getAttribute("aria-label") ||
      ownText(p).split("\n")[0] ||
      ""
    ).slice(0, 80);
  }

  const replyText = (n: Node): string => {
    if (n.nodeType === TYPE_TEXT) return n.textContent || "";
    if (inPanel(n)) return "";
    const el = n as HTMLElement;
    if (!panels.some((p) => el.contains(p))) return el.innerText || el.textContent || "";
    return Array.from(el.childNodes)
      .filter((c) => c.nodeType === 1 || c.nodeType === 3)
      .map(replyText)
      .join("\n");
  };

  let nodes: Element[] = [];
  for (const s of sels) {
    const l = safeQueryAll(document, s);
    const replies = l.filter((n) => !inPanel(n));
    if (replies.length) {
      nodes = replies;
      break;
    }
  }
  nodes = nodes.filter((n) => !nodes.some((o) => o !== n && o.contains(n)));
  const filled = nodes.filter((n) => replyText(n).trim());
  const last = filled[filled.length - 1];
  const codes = last
    ? Array.from(last.querySelectorAll("pre, code, .scriptor-component-code-block"))
        .filter(
          (c) =>
            !inPanel(c) &&
            (c.tagName === "PRE" ||
              c.classList.contains("scriptor-component-code-block") ||
              (!c.closest("pre") && !c.closest(".scriptor-component-code-block"))),
        )
        .map((c) => {
          if (c.classList.contains("scriptor-component-code-block")) {
            const tb = c.querySelector('[role="textbox"]');
            if (!tb) return "";
            const lines = Array.from(tb.querySelectorAll("[data-line-index]"))
              .filter((el) => !el.parentElement?.closest("[data-line-index]"))
              .map((el) => ({
                raw: (el.getAttribute("data-line-index") || "").trim(),
                text: el.textContent || "",
              }))
              .filter((x) => /^\d+$/.test(x.raw))
              .map((x) => ({ idx: Number(x.raw), text: x.text }))
              .sort((a, b) => a.idx - b.idx);
            return lines.map((x) => x.text).join("\n");
          }
          return c.textContent || "";
        })
    : [];

  let outside = document.body ? document.body.innerText || document.body.textContent || "" : "";
  const drop = safeQueryAll(
    document,
    userSelector +
      ',#m365-chat-editor-target-element,[data-lexical-editor="true"],[role="textbox"][contenteditable],pre,.scriptor-component-code-block',
  ).concat(nodes, panels);
  drop.sort(
    (a, b) =>
      ((b as HTMLElement).innerText || b.textContent || "").length -
      ((a as HTMLElement).innerText || a.textContent || "").length,
  );
  for (const u of drop) {
    const t = (u as HTMLElement).innerText || u.textContent || "";
    if (t && t.length > 3) outside = outside.split(t).join(" ");
  }
  const text = last ? replyText(last) : "";
  let lastText = text;
  if (last) {
    for (const p of Array.from(last.querySelectorAll("pre, .scriptor-component-code-block"))) {
      const t = (p as HTMLElement).innerText || p.textContent || "";
      if (t && t.length > 3) lastText = lastText.split(t).join(" ");
    }
  }

  const bannerRx = new RegExp(args.modelBannerPattern, "i");
  const errRx = new RegExp(args.copilotErrorPattern, "i");
  const noticeTexts: string[] = [];
  for (const n of safeQueryAll(document, args.noticeSelector)) {
    if (
      safeClosest(n, protectedRoots) ||
      safeQueryAll(n, protectedRoots).length ||
      safeClosest(n, 'nav,aside,[role="navigation"],[role="complementary"]') ||
      panels.some((p) => p.contains(n) || n.contains(p))
    ) {
      continue;
    }
    if (!shown(n)) continue;
    const t = ((n as HTMLElement).innerText || n.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
    if (t && t.length <= 600 && !noticeTexts.includes(t)) noticeTexts.push(t);
  }
  const outsideLines = outside.split(/\n+/);
  const bannerLines = noticeTexts
    .concat(outsideLines)
    .filter((l) => l && l.length <= 600 && bannerRx.test(l));
  const bannerM = bannerLines.length ? bannerRx.exec(bannerLines[0]) : null;
  const limRx = new RegExp(args.limitPattern, "i");
  const busyRx = new RegExp(args.busyPattern, "i");
  const autoRx =
    /(?:Auto|自動)\s*を使用|using\s+(?:Auto|automatic)|switched\s+(?:you\s+)?to\s+(?:Auto|automatic)/i;
  const outsideRest = outsideLines
    .filter((l) => !bannerRx.test(l) || (limRx.test(l) && !autoRx.test(l)))
    .join("\n");
  const errText = noticeTexts.find((t) => errRx.test(t)) || "";
  const errM = errText ? errRx.exec(errText) : null;
  const scope = lastText + "\n" + outsideRest;
  const lim = limRx.exec(scope);
  const busy = busyRx.exec(scope);
  const where = (m: RegExpExecArray | null): "reply" | "page" | null =>
    !m ? null : lastText.includes(m[0]) ? "reply" : "page";

  // 生成中判定（Test-KoseiCopilotGenerating + stopSelectors）
  let stopVisible = false;
  for (const s of args.stopSelectors) {
    if (safeQueryAll(document, s).some(visible)) {
      stopVisible = true;
      break;
    }
  }
  if (!stopVisible) {
    const btns = Array.from(document.querySelectorAll('button,[role="button"]')).filter(visible);
    stopVisible = btns.some((el) =>
      /^(stop|停止|応答を停止|生成を停止する?|stop generating)$/i.test(
        (el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || "").trim(),
      ),
    );
  }
  const streamingVisible = Array.from(
    document.querySelectorAll(
      '[aria-busy="true"],[data-state="streaming"],[data-status="streaming"],[class*="streaming" i]',
    ),
  ).some(visible);

  // copyReady
  let copyReady = false;
  if (last) {
    const boxSels = [
      '[data-testid="copilot-message-div"]',
      '[data-testid="chatOutput"]',
      '[data-testid="chat-response-message"]',
      '[role="article"]',
      '[data-testid="lastChatMessage"]',
    ];
    let msgBox: Element | null = null;
    for (const bs of boxSels) {
      const cand = safeClosest(last, bs);
      if (cand && !nodes.some((n) => n !== last && cand.contains(n))) {
        msgBox = cand;
        break;
      }
    }
    for (const s of args.copySelectors) {
      const copyBtns = safeQueryAll(document, s).filter(visible);
      if (
        copyBtns.some(
          (b) =>
            last.contains(b) ||
            Boolean(last.parentElement && last.parentElement.contains(b)) ||
            Boolean(msgBox && msgBox.contains(b)),
        )
      ) {
        copyReady = true;
        break;
      }
    }
  }

  // answerHtml（推論パネルを除外した HTML）
  let answerHtml = "";
  if (last) {
    if (!panels.some((p) => last.contains(p))) {
      answerHtml = last.innerHTML;
    } else {
      const clone = last.cloneNode(true) as HTMLElement;
      for (const p of safeQueryAll(clone, panelSel)) {
        p.remove();
      }
      answerHtml = clone.innerHTML;
    }
  }

  // 会話 ID 抽出
  let conversation = "";
  for (const s of args.conversationSelectors) {
    const c = safeQueryAll(document, s)[0];
    const id = c?.getAttribute("data-conversation-id");
    if (id) {
      conversation = id;
      break;
    }
  }
  if (!conversation) {
    try {
      const u = new URL(location.href);
      conversation =
        u.searchParams.get("conversationId") ??
        u.searchParams.get("threadId") ??
        location.pathname.match(/\/chat\/(?:conversation\/)?([0-9a-f-]{16,})(?:\/|$)/i)?.[1] ??
        "";
    } catch {
      conversation = "";
    }
  }

  return {
    panels: active.length + progress.length,
    progress: progress.length,
    progressLabel,
    activityLen: activityText.length,
    activity: `${activityText.length}/${hash}`,
    text,
    answerHtml,
    copyReady,
    count: filled.length,
    codes,
    limit: lim ? lim[0] : null,
    busy: busy ? busy[0] : null,
    limitIn: where(lim),
    busyIn: where(busy),
    url: location.href,
    conversation,
    banner: bannerM ? bannerM[0] : null,
    bannerText: bannerLines.length ? bannerLines[0].slice(0, 300) : "",
    error: errM ? errM[0] : null,
    errorText: errText.slice(0, 300),
    users: allUsers.length,
    generating: stopVisible || streamingVisible,
    stopVisible,
    streamingVisible,
  };
}

export interface TagUploadInputResult {
  editor: boolean;
  picked: number;
  frame: number;
  inputs: Array<{
    i: number;
    id: string;
    accept: string;
    inComposer: boolean;
    hasOnChange: boolean | null;
    disabled: boolean;
    frame: number;
    score: number;
  }>;
}

/** Invoke-AllinTagUploadInput 忠実移植 */
export function domTagUploadInput(inputSelectors: string[]): TagUploadInputResult {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  let editor: Element | null = null;
  for (const d of docs) {
    for (const s of inputSelectors) {
      let e: Element | null = null;
      try {
        e = d.querySelector(s);
      } catch {
        // invalid selector
      }
      if (visible(e)) {
        editor = e;
        break;
      }
    }
    if (editor) break;
  }
  const composer: Element[] = [];
  for (
    let e = editor && editor.parentElement, i = 0;
    e && i < 10 && !/^(BODY|HTML)$/.test(e.tagName);
    e = e.parentElement, i++
  ) {
    composer.push(e);
  }
  const composerLevel = (el: Element): number => composer.findIndex((a) => a.contains(el));

  for (const d of docs) {
    for (const e of Array.from(d.querySelectorAll("[data-allin-upload]"))) {
      e.removeAttribute("data-allin-upload");
    }
  }
  const accepts = (a: string): "any" | "txt" | "no" => {
    const v = String(a || "").trim().toLowerCase();
    if (!v) return "any";
    const parts = v.split(",").map((s) => s.trim());
    return parts.some(
      (p) => p === ".txt" || p === "text/plain" || p === "text/*" || p === "*/*" || p === "*",
    )
      ? "txt"
      : "no";
  };
  const rows: Array<{
    el: HTMLInputElement;
    i: number;
    id: string;
    accept: string;
    inComposer: boolean;
    level: number;
    hasOnChange: boolean | null;
    disabled: boolean;
    frame: number;
    score: number;
  }> = [];
  docs.forEach((d, frame) => {
    for (const el of Array.from(d.querySelectorAll<HTMLInputElement>('input[type="file"]'))) {
      const accept = el.getAttribute("accept") || "";
      const level = frame === 0 ? composerLevel(el) : -1;
      let hasOnChange: boolean | null = null;
      try {
        const record = el as unknown as Record<string, unknown>;
        const k = Object.keys(record).find((key) => key.startsWith("__reactProps"));
        if (k) {
          const props = record[k] as { onChange?: unknown } | undefined;
          hasOnChange = typeof props?.onChange === "function";
        }
      } catch {
        hasOnChange = null;
      }
      const disabled = Boolean(el.disabled) || el.hasAttribute("disabled");
      const acc = accepts(accept);
      let score = 0;
      if (disabled || el.isConnected === false) {
        score = -1000;
      } else {
        if (el.id === "upload-file-button") score += 100;
        if (level >= 0) score += 60 - level * 4;
        score += acc === "txt" ? 30 : acc === "any" ? 20 : -200;
        if (hasOnChange === true) score += 15;
        else if (hasOnChange === false) score -= 10;
      }
      rows.push({
        el,
        i: rows.length,
        id: el.id || "",
        accept: accept.slice(0, 80),
        inComposer: level >= 0,
        level,
        hasOnChange,
        disabled,
        frame,
        score,
      });
    }
  });
  const best = rows
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)[0];
  if (best) best.el.setAttribute("data-allin-upload", "1");
  return {
    editor: Boolean(editor),
    picked: best ? best.i : -1,
    frame: best ? best.frame : -1,
    inputs: rows.map((r) => ({
      i: r.i,
      id: r.id,
      accept: r.accept,
      inComposer: r.inComposer,
      hasOnChange: r.hasOnChange,
      disabled: r.disabled,
      frame: r.frame,
      score: r.score,
    })),
  };
}

/** Get-AllinAttachButtonJs 忠実移植 */
export function domClickAttachButton(inputSelectors: string[]): {
  clicked: boolean;
  label: string;
  inComposer: boolean;
  n: number;
} {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  let editor: Element | null = null;
  for (const d of docs) {
    for (const s of inputSelectors) {
      let e: Element | null = null;
      try {
        e = d.querySelector(s);
      } catch {
        // invalid selector
      }
      if (visible(e)) {
        editor = e;
        break;
      }
    }
    if (editor) break;
  }
  const composer: Element[] = [];
  for (
    let e = editor && editor.parentElement, i = 0;
    e && i < 10 && !/^(BODY|HTML)$/.test(e.tagName);
    e = e.parentElement, i++
  ) {
    composer.push(e);
  }
  const composerLevel = (el: Element): number => composer.findIndex((a) => a.contains(el));

  for (const d of docs) {
    for (const e of Array.from(d.querySelectorAll('input[type="file"]'))) {
      e.setAttribute("data-allin-seen", "1");
    }
    for (const e of Array.from(d.querySelectorAll("[data-allin-attach-btn]"))) {
      e.removeAttribute("data-allin-attach-btn");
    }
  }
  const btnRx =
    /コンテンツを追加|ファイルを追加|添付|Add content|Add images or files|Attach|アップロード/i;
  const badRx =
    /送信|\bsend\b|フィードバック|feedback|サイドバー|sidebar|削除|remove|delete|dismiss|閉じる|close|停止|\bstop\b/i;
  const clean = (v: string | null | undefined): string =>
    String(v || "")
      .replace(/\s+/g, " ")
      .trim();
  const chipAreaSel =
    '.fai-AttachmentList,.fx-Attachment,.fai-BebopAttachment,[focusgroup^="toolbar"][aria-label*="添付"],[focusgroup^="toolbar"][aria-label*="attach" i],[role="toolbar"][aria-label*="添付"],[role="toolbar"][aria-label*="attach" i]';
  const inChipArea = (b: Element): boolean => {
    try {
      return Boolean(b.closest(chipAreaSel));
    } catch {
      return false;
    }
  };
  const cands: Array<{ el: HTMLElement; label: string; inComposer: boolean; score: number }> = [];
  for (const d of docs) {
    for (const b of Array.from(d.querySelectorAll('button,[role="button"]'))) {
      if (
        (b as HTMLButtonElement).disabled ||
        b.getAttribute("aria-disabled") === "true" ||
        !visible(b) ||
        inChipArea(b)
      ) {
        continue;
      }
      const label = clean(b.getAttribute("aria-label") || b.getAttribute("title") || b.textContent);
      const uploadButton = b.id === "upload-file-button" && b.tagName === "BUTTON";
      if (!uploadButton && (!btnRx.test(label) || badRx.test(label))) continue;
      const level = composerLevel(b);
      cands.push({
        el: b,
        label,
        inComposer: level >= 0,
        score: (uploadButton ? 500 : 100) + (level >= 0 ? 50 - level * 3 : 0),
      });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0];
  if (best) {
    best.el.setAttribute("data-allin-attach-btn", "1");
    best.el.click();
  }
  return {
    clicked: Boolean(best),
    label: best ? best.label.slice(0, 60) : "",
    inComposer: best ? best.inComposer : false,
    n: cands.length,
  };
}

/** Get-AllinUploadMenuJs 忠実移植 */
export function domClickUploadMenu(): {
  clicked: boolean;
  label: string;
  n: number;
  newInputs: number;
} {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  const strongRx =
    /(この)?デバイスからアップロード|Upload from (this )?device|コンピューターから|ローカル|from (this )?(device|computer)/i;
  const weakRx = /ファイル|upload|アップロード/i;
  const cloudRx = /OneDrive|SharePoint|クラウド|cloud|Teams|Outlook|Loop|最近|recent/i;
  const menuSel =
    '[role="menu"],[role="menubar"],[role="listbox"],[role="dialog"],[data-popper-placement],.fui-MenuPopover,.fui-MenuList,.fui-PopoverSurface';
  const clean = (v: string | null | undefined): string =>
    String(v || "")
      .replace(/\s+/g, " ")
      .trim();
  let cands: Array<{ el: HTMLElement; label: string; score: number }> = [];
  for (const d of docs) {
    for (const e of Array.from(
      d.querySelectorAll(
        '[role="menuitem"],[role="menuitemradio"],[role="option"],button,[role="button"],li',
      ),
    )) {
      if (
        e.hasAttribute("data-allin-attach-btn") ||
        (e as HTMLButtonElement).disabled ||
        e.getAttribute("aria-disabled") === "true" ||
        !visible(e)
      ) {
        continue;
      }
      if (!/^menuitem/i.test(e.getAttribute("role") || "") && !e.closest(menuSel)) continue;
      const label = clean(e.getAttribute("aria-label") || e.textContent || e.getAttribute("title"));
      if (!label || label.length > 80 || cloudRx.test(label)) continue;
      const score = strongRx.test(label) ? 100 : weakRx.test(label) ? 40 : 0;
      if (score) cands.push({ el: e, label, score });
    }
  }
  cands = cands.filter(
    (c) => !cands.some((o) => o !== c && o.score >= c.score && c.el.contains(o.el)),
  );
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0];
  const newInputs = docs.reduce(
    (n, d) =>
      n +
      Array.from(d.querySelectorAll('input[type="file"]')).filter(
        (e) => !e.hasAttribute("data-allin-seen"),
      ).length,
    0,
  );
  if (best) best.el.click();
  return {
    clicked: Boolean(best),
    label: best ? best.label.slice(0, 60) : "",
    n: cands.length,
    newInputs,
  };
}

export interface AttachmentSnapshotArgs {
  itemSelectors: string[];
  nameSelectors: string[];
  listSelectors: string[];
  expectedNames: string[];
  includeHtml?: boolean;
}

export interface AttachmentSnapshotResult {
  count: number;
  items: Array<{ name: string; names: string[]; live: string; busy: boolean }>;
  usedItemSelector: string;
  usedListSelector: string;
  laxUsed: boolean;
  listHtml: string;
}

/** Get-KoseiAttachmentSnapshot + AllinTurn allinChipToken パッチ忠実移植 */
export function domReadAttachmentSnapshot(
  args: AttachmentSnapshotArgs,
): AttachmentSnapshotResult {
  const itemSels = args.itemSelectors;
  const nameSels = args.nameSelectors;
  const listSels = args.listSelectors;
  const expectedNames = args.expectedNames;
  const semanticListSels = [
    '[focusgroup^="toolbar"][aria-label="添付ファイル"]',
    '[focusgroup^="toolbar"][aria-label*="attach" i]',
  ];
  const semanticItemSel = '[data-overflow-item="true"][aria-label]';
  const fallbackItemSels = [
    semanticItemSel,
    "[data-filename]",
    "[data-file-name]",
    "[data-attachment-file-name]",
    ".fai-BebopAttachment",
    ".fai-Attachment",
    '[class*="Attachment" i]',
    '[role="listitem"]',
  ];
  const fileSuffix =
    /\.(?:pdf|txt|md|docx?|xlsx?|csv|pptx?|zip|json|html?|png|jpe?g|bmp|webp)(?:[…‥]|\.)?$/iu;
  const fileTokenRe =
    /[^\s"'<>()[\]{}、。,:：;；!?！？|]+?\.(?:pdf|txt|md|docx?|xlsx?|csv|pptx?|zip|json|html?|png|jpe?g|bmp|webp)(?:[…‥])?(?![A-Za-z0-9._-])/giu;
  const knownPrefixRe =
    /^(?:添付ファイル|ファイル名|filename|file\s*name|attachment|attached|file|name)\s*[:：]?\s*/iu;
  const knownSuffixRe =
    /(?:\s*(?:[-–—:：|]\s*)?\(?\s*(?:アップロード(?:完了|済み|中)?|uploaded?|uploading|complete(?:d)?|processing|pending|準備中|処理中|完了|失敗|failed|error)\s*\)?\s*)$/iu;
  const clean = (value: string | null | undefined): string =>
    (value ?? "").replace(/\s+/g, " ").trim();
  const normalize = (value: string | null | undefined): string => {
    const text = clean(value);
    try {
      return text.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ");
    } catch {
      return text.toLocaleLowerCase().replace(/\s+/g, " ");
    }
  };
  const expected = expectedNames
    .map((raw) => ({ raw: clean(raw), norm: normalize(raw) }))
    .filter((x) => x.raw && x.norm);
  const stripDecorations = (value: string | null | undefined): string =>
    clean(value)
      .replace(/[.…‥]+$/g, "")
      .replace(knownPrefixRe, "")
      .replace(knownSuffixRe, "")
      .replace(/[.…‥]+$/g, "")
      .trim();
  const extractFileTokens = (value: string | null | undefined): string[] => {
    const text = clean(value);
    const tokenMatches = text.match(fileTokenRe) || [];
    return [
      ...new Set(tokenMatches.map(stripDecorations).filter((token) => fileSuffix.test(token))),
    ];
  };
  const allinChipToken = (hay: string, needle: string): boolean => {
    if (!needle) return false;
    const nameChar = (c: string): boolean => Boolean(c && /[\p{L}\p{N}\p{M}._-]/u.test(c));
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
      let j = i + needle.length;
      while (j < hay.length && /[.…‥]/.test(hay[j])) j++;
      if (!nameChar(i > 0 ? hay[i - 1] : "") && !nameChar(hay[j] || "")) return true;
    }
    return false;
  };
  const extractNames = (value: string | null | undefined): string[] => {
    const text = clean(value);
    if (!text) return [];
    const tokens = extractFileTokens(text);
    if (!expected.length) return tokens;
    const decorated = stripDecorations(text);
    const decoratedNorm = normalize(decorated);
    const exactHits =
      decoratedNorm && fileSuffix.test(decorated)
        ? expected.filter((entry) => entry.norm === decoratedNorm).map((entry) => entry.raw)
        : [];
    if (exactHits.length) return exactHits;
    const textNorm = normalize(text);
    return expected
      .filter((entry) => allinChipToken(textNorm, entry.norm))
      .map((entry) => entry.raw);
  };
  const addNodeValues = (node: Element | null, values: Array<string | null>): void => {
    if (!node) return;
    values.push(node.textContent);
    try {
      for (const attr of node.getAttributeNames()) {
        if (attr === "title" || attr.startsWith("aria-") || attr.startsWith("data-")) {
          values.push(node.getAttribute(attr));
        }
      }
    } catch {
      // ignore
    }
  };
  const nameCandidates = (el: Element | null): string[] => {
    if (!el) return [];
    const values: Array<string | null> = [];
    for (const selector of nameSels) {
      if (!selector) continue;
      try {
        for (const node of Array.from(el.querySelectorAll(selector))) addNodeValues(node, values);
      } catch {
        // ignore
      }
    }
    addNodeValues(el, values);
    try {
      for (const node of Array.from(el.querySelectorAll("*"))) addNodeValues(node, values);
    } catch {
      // ignore
    }
    return [...new Set(values.flatMap(extractNames).filter(Boolean))];
  };
  const styleOk = (x: Element | null): boolean => {
    if (!x) return false;
    const w = x.ownerDocument.defaultView;
    if (!w) return true;
    const s = w.getComputedStyle(x);
    return s.display !== "none" && s.visibility !== "hidden";
  };
  const strict = (x: Element | null): boolean => {
    if (!x || !styleOk(x)) return false;
    const r = x.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const loose = (x: Element | null): boolean => {
    if (!x || !styleOk(x)) return false;
    try {
      const elWithCv = x as HTMLElement & {
        checkVisibility?: (o: { visibilityProperty: boolean }) => boolean;
      };
      if (typeof elWithCv.checkVisibility === "function") {
        return elWithCv.checkVisibility({ visibilityProperty: true });
      }
    } catch {
      // ignore
    }
    for (let e: Element | null = x; e && e.nodeType === 1; e = e.parentElement) {
      if (!styleOk(e)) return false;
    }
    return true;
  };
  const isAggregateWrapper = (x: Element | null): boolean => {
    if (!x || !x.matches) return false;
    try {
      if (x.matches(semanticItemSel)) return false;
    } catch {
      // ignore
    }
    try {
      return Boolean(x.querySelector(semanticItemSel));
    } catch {
      return false;
    }
  };
  const isItemCandidate = (x: Element | null): x is Element => Boolean(x && !isAggregateWrapper(x));
  const queryIncludingRoot = (root: ParentNode & { matches?: (s: string) => boolean }, selector: string): Element[] => {
    const found: Element[] = [];
    try {
      if (root && typeof root.matches === "function" && root.matches(selector)) {
        found.push(root as unknown as Element);
      }
    } catch {
      // ignore
    }
    try {
      found.push(...Array.from(root.querySelectorAll(selector)));
    } catch {
      // ignore
    }
    return [...new Set(found)];
  };
  let laxUsed = false;
  const pick = (
    root: ParentNode & { matches?: (s: string) => boolean },
    selectors: string[],
    itemCandidates = false,
  ): { found: Element[]; sel: string } => {
    for (const selector of selectors) {
      if (!selector) continue;
      let found: Element[] = [];
      try {
        found = queryIncludingRoot(root, selector).filter(
          (x) => strict(x) && (!itemCandidates || isItemCandidate(x)),
        );
      } catch {
        // invalid selector
      }
      if (found.length) return { found, sel: selector };
    }
    for (const selector of selectors) {
      if (!selector) continue;
      let found: Element[] = [];
      try {
        found = queryIncludingRoot(root, selector).filter(
          (x) => loose(x) && (!itemCandidates || isItemCandidate(x)),
        );
      } catch {
        // invalid selector
      }
      if (found.length) {
        laxUsed = true;
        return { found, sel: selector };
      }
    }
    return { found: [], sel: "" };
  };
  const docs: Document[] = [document];
  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (frame.contentDocument) docs.push(frame.contentDocument);
    } catch {
      // ignore
    }
  }
  let list: Element | null = null;
  let usedListSelector = "";
  for (const doc of docs) {
    const result = pick(doc, [...new Set([...listSels, ...semanticListSels])]);
    if (result.found.length) {
      list = result.found[result.found.length - 1];
      usedListSelector = result.sel;
      break;
    }
  }
  const scope: ParentNode & { matches?: (s: string) => boolean } = list || document;
  const firstPick = pick(scope, itemSels, true);
  let els = firstPick.found;
  let usedItemSelector = firstPick.sel;

  const appendVisibleNodes = (selector: string, seen: Set<Element>): number => {
    if (!selector) return 0;
    let found: Element[] = [];
    try {
      found = queryIncludingRoot(scope, selector).filter((x) => strict(x) && isItemCandidate(x));
    } catch {
      // invalid selector
    }
    if (!found.length) {
      try {
        found = queryIncludingRoot(scope, selector).filter((x) => loose(x) && isItemCandidate(x));
        if (found.length) laxUsed = true;
      } catch {
        found = [];
      }
    }
    let added = 0;
    for (const el of found) {
      if (seen.has(el)) continue;
      seen.add(el);
      els.push(el);
      added++;
    }
    return added;
  };
  if (expected.length) {
    const seen = new Set(els);
    const expectedCovered = (): boolean =>
      expected.every((entry) =>
        els.some((el) => nameCandidates(el).some((name) => normalize(name) === entry.norm)),
      );
    const fallbackUsed: string[] = [];
    for (const selector of fallbackItemSels) {
      if (expectedCovered()) break;
      if (appendVisibleNodes(selector, seen) > 0) fallbackUsed.push(selector);
    }
    if (fallbackUsed.length) {
      const primaryLabel = usedItemSelector ? "primary:" + usedItemSelector : "fallback";
      usedItemSelector =
        primaryLabel + " + " + fallbackUsed.map((selector) => "fallback:" + selector).join(" + ");
    }
  } else if (!els.some((el) => nameCandidates(el).length)) {
    for (const selector of fallbackItemSels) {
      let found: Element[] = [];
      try {
        found = queryIncludingRoot(scope, selector).filter(
          (el) => isItemCandidate(el) && nameCandidates(el).length && (strict(el) || loose(el)),
        );
      } catch {
        // invalid selector
      }
      if (found.length) {
        els = found;
        usedItemSelector = "fallback:" + selector;
        break;
      }
    }
  }
  const items = els.map((el) => {
    const names = nameCandidates(el);
    const liveEl = el.matches && el.matches("[aria-live]") ? el : el.querySelector("[aria-live]");
    const busySel =
      '[role="progressbar"],progress,[aria-busy="true"],[class*="progress" i],[class*="spinner" i]';
    const busy = Boolean(
      (el.matches && el.matches(busySel)) || el.querySelector(busySel),
    );
    return {
      name: names[0] || "",
      names,
      live: liveEl ? clean(liveEl.textContent) : "",
      busy,
    };
  });
  return {
    count: items.length,
    items,
    usedItemSelector,
    usedListSelector,
    laxUsed,
    listHtml: args.includeHtml && list ? list.outerHTML.slice(0, 4000) : "",
  };
}

/** Get-AllinAttachToolbarProbe 忠実移植 */
export function domReadAttachToolbarProbe(listSelectors: string[]): {
  lists: number;
  items: number;
  busyUnnamed: number;
} {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  const listSels = [
    ".fai-AttachmentList",
    '[focusgroup^="toolbar"][aria-label*="添付"]',
    '[focusgroup^="toolbar"][aria-label*="attach" i]',
    '[role="toolbar"][aria-label*="添付"]',
    '[role="toolbar"][aria-label*="attach" i]',
    ...listSelectors,
  ];
  const itemSel =
    '[data-overflow-item],.fai-BebopAttachment,.fai-Attachment,.fx-Attachment,[data-testid*="attachment" i],[role="listitem"],[data-filename],[data-file-name]';
  const busySel =
    '[role="progressbar"],progress,[aria-busy="true"],[class*="progress" i],[class*="spinner" i]';
  const fileRx =
    /\.(?:pdf|txt|md|docx?|xlsx?|csv|pptx?|zip|json|html?|png|jpe?g|bmp|webp)(?![A-Za-z0-9_-])/i;
  const lists: Element[] = [];
  for (const d of docs) {
    for (const s of listSels) {
      let a: Element[] = [];
      try {
        a = Array.from(d.querySelectorAll(s));
      } catch {
        // invalid selector
      }
      for (const e of a) {
        if (visible(e) && !lists.includes(e)) lists.push(e);
      }
    }
  }
  const cands = new Set<Element>();
  for (const l of lists) {
    let a: Element[] = [];
    try {
      a = Array.from(l.querySelectorAll(itemSel));
    } catch {
      // invalid selector
    }
    for (const e of a) {
      if (visible(e) && !lists.includes(e)) cands.add(e);
    }
  }
  const all = Array.from(cands);
  const top = all.filter((e) => !all.some((o) => o !== e && o.contains(e)));
  const text = (e: Element): string =>
    [e.getAttribute("aria-label"), e.getAttribute("title"), e.textContent]
      .filter(Boolean)
      .join(" ");
  const isBusy = (e: Element): boolean => {
    try {
      return e.matches(busySel) || Boolean(e.querySelector(busySel));
    } catch {
      return false;
    }
  };
  return {
    lists: lists.length,
    items: top.length,
    busyUnnamed: top.filter((e) => isBusy(e) && !fileRx.test(text(e))).length,
  };
}

/** Get-AllinAttachOverflowCount 忠実移植 */
export function domReadAttachOverflowCount(args: {
  inputSelectors: string[];
  listSelectors: string[];
}): { n: number; found: boolean; label: string } {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  let editor: Element | null = null;
  for (const d of docs) {
    for (const s of args.inputSelectors) {
      let e: Element | null = null;
      try {
        e = d.querySelector(s);
      } catch {
        // invalid selector
      }
      if (visible(e)) {
        editor = e;
        break;
      }
    }
    if (editor) break;
  }
  const composer: Element[] = [];
  for (
    let e = editor && editor.parentElement, i = 0;
    e && i < 10 && !/^(BODY|HTML)$/.test(e.tagName);
    e = e.parentElement, i++
  ) {
    composer.push(e);
  }
  const composerLevel = (el: Element): number => composer.findIndex((a) => a.contains(el));

  const listSels = [
    ".fai-AttachmentList",
    '[focusgroup^="toolbar"][aria-label*="添付"]',
    '[focusgroup^="toolbar"][aria-label*="attach" i]',
    '[role="toolbar"][aria-label*="添付"]',
    '[role="toolbar"][aria-label*="attach" i]',
    ...args.listSelectors,
  ];
  const chipSel =
    '.fx-Attachment,.fai-BebopAttachment,[data-testid="attachment-chip"],[data-testid*="attachment-item" i],[data-overflow-item="true"][aria-label]';
  const stopSel = 'main,[role="main"],[role="log"],nav';
  const inChip = (e: Element): boolean => {
    try {
      return Boolean(e.closest(chipSel));
    } catch {
      return false;
    }
  };
  const lists: Element[] = [];
  for (const d of docs) {
    for (const s of listSels) {
      let a: Element[] = [];
      try {
        a = Array.from(d.querySelectorAll(s));
      } catch {
        // invalid selector
      }
      for (const e of a) {
        if (visible(e) && !lists.includes(e)) lists.push(e);
      }
    }
  }
  const scopes: Element[] = lists.slice();
  const addScope = (e: Element | null): void => {
    if (e && !scopes.includes(e)) {
      let stop = false;
      try {
        stop = e.matches(stopSel);
      } catch {
        // invalid selector
      }
      if (!stop) scopes.push(e);
    }
  };
  for (const l of lists) addScope(l.parentElement);
  for (let i = 0; i < Math.min(6, composer.length); i++) {
    let stop = false;
    try {
      stop = composer[i].matches(stopSel);
    } catch {
      // invalid selector
    }
    if (stop) break;
    addScope(composer[i]);
  }
  for (const d of docs) {
    let chips: Element[] = [];
    try {
      chips = Array.from(d.querySelectorAll(chipSel));
    } catch {
      // invalid selector
    }
    for (const c of chips) {
      if (!visible(c) || (composer.length && composerLevel(c) < 0)) continue;
      addScope(c.parentElement);
      if (c.parentElement) addScope(c.parentElement.parentElement);
    }
  }
  const clean = (v: string | null | undefined): string =>
    String(v || "")
      .replace(/\s+/g, " ")
      .trim();
  const numOf = (t: string | null | undefined): number => {
    const v = clean(t);
    const m =
      /^[+＋]\s*(\d{1,3})$/.exec(v) ||
      /(?:^|\s)[+＋]\s*(\d{1,3})(?=\s|$)/.exec(v) ||
      /(?:^|[\s(（])(\d{1,3})\s*(?:more|件|個|つ)(?=\s|$|の|[)）])/i.exec(v) ||
      /(?:^|\s)(?:さらに|他|ほか)\s*(\d{1,3})(?:\s*(?:件|個|つ|more))?(?=\s|$|の|[)）])/.exec(v);
    return m ? parseInt(m[1], 10) : 0;
  };
  const markSel =
    '.fx-AttachmentOverflowMenuButton,[class*="OverflowMenuButton" i],[class*="overflowMenu" i],[data-testid*="overflow" i],button[aria-haspopup][aria-label*="+"],button[aria-haspopup][aria-label*="more" i],button[aria-haspopup][aria-label*="その他"],button[aria-label*="さらに"]';
  let n = 0;
  let found = false;
  let label = "";
  const seen = new Set<Element>();
  for (const sc of scopes) {
    let marks: Element[] = [];
    try {
      marks = Array.from(sc.querySelectorAll(markSel));
    } catch {
      // invalid selector
    }
    for (const m of marks) {
      if (seen.has(m) || !visible(m) || inChip(m)) continue;
      seen.add(m);
      found = true;
      const t = [m.getAttribute("aria-label"), m.getAttribute("title"), m.textContent]
        .filter(Boolean)
        .join(" ");
      const k = numOf(m.textContent) || numOf(m.getAttribute("aria-label")) || numOf(t);
      if (k > n) n = k;
      if (!label) label = clean(t).slice(0, 60);
    }
    let texts: Element[] = [];
    try {
      texts = Array.from(sc.querySelectorAll('button,[role="button"],span,div'));
    } catch {
      // invalid selector
    }
    for (const e of texts) {
      if (seen.has(e) || !visible(e) || inChip(e)) continue;
      const t = clean(e.textContent);
      if (!/^[+＋]\s*\d{1,3}$/.test(t)) continue;
      seen.add(e);
      found = true;
      const k = numOf(t);
      if (k > n) n = k;
      if (!label) label = t;
    }
  }
  if (found && !n) {
    let hidden = 0;
    for (const l of lists) {
      let a: Element[] = [];
      try {
        a = Array.from(l.querySelectorAll("[data-overflow-item]"));
      } catch {
        // invalid selector
      }
      for (const e of a) {
        try {
          const w = e.ownerDocument.defaultView;
          if (!w) continue;
          const cs = w.getComputedStyle(e);
          if (cs.display === "none" || cs.visibility === "hidden") hidden++;
        } catch {
          // ignore
        }
      }
    }
    n = hidden;
  }
  return { n, found, label };
}

export interface AttachDiagnosticResult {
  toasts: string[];
  uploads: number;
  uploadsNamed: number;
  chipCount: number;
  tempChat: boolean;
  vis: string;
}

/** Get-AllinAttachDiagnostic 忠実移植（会話本文・個人情報は除外） */
export function domReadAttachDiagnostic(args: {
  inputSelectors: string[];
  itemSelectors: string[];
  userSelector: string;
  expectedNames: string[];
  baselineMs: number | null;
}): AttachDiagnosticResult {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  let editor: Element | null = null;
  for (const d of docs) {
    for (const s of args.inputSelectors) {
      let e: Element | null = null;
      try {
        e = d.querySelector(s);
      } catch {
        // invalid selector
      }
      if (visible(e)) {
        editor = e;
        break;
      }
    }
    if (editor) break;
  }
  const composer: Element[] = [];
  for (
    let e = editor && editor.parentElement, i = 0;
    e && i < 10 && !/^(BODY|HTML)$/.test(e.tagName);
    e = e.parentElement, i++
  ) {
    composer.push(e);
  }
  const composerLevel = (el: Element): number => composer.findIndex((a) => a.contains(el));
  const clean = (v: string | null | undefined): string =>
    String(v || "")
      .replace(/\s+/g, " ")
      .trim();
  const privateSel =
    args.userSelector +
    ',[data-content="ai-message"],[data-testid="markdown-reply"],[data-message-author-role="assistant"],[contenteditable="true"],[role="textbox"],textarea';
  const isPrivate = (e: Element): boolean => {
    try {
      return Boolean(
        e.closest(privateSel) || e.querySelector(privateSel) || (editor && e.contains(editor)),
      );
    } catch {
      return true;
    }
  };
  const toasts: string[] = [];
  for (const d of docs) {
    for (const e of Array.from(
      d.querySelectorAll('[role="alert"],[role="status"],.fui-Toast,.fui-MessageBar'),
    )) {
      if (toasts.length >= 4 || !visible(e) || isPrivate(e)) continue;
      const t = clean(e.textContent).slice(0, 120);
      if (t && !toasts.includes(t)) toasts.push(t);
    }
  }
  const chipSels = [
    ...args.itemSelectors,
    "[data-overflow-item]",
    '[class*="Attachment" i]',
    '[data-testid*="attachment" i]',
    '[role="listitem"]',
  ];
  const seen = new Set<Element>();
  const chips: Element[] = [];
  for (const d of docs) {
    for (const s of chipSels) {
      let found: Element[] = [];
      try {
        found = Array.from(d.querySelectorAll(s));
      } catch {
        // invalid selector
      }
      for (const e of found) {
        if (seen.has(e) || !visible(e) || isPrivate(e) || (composer.length && composerLevel(e) < 0)) {
          continue;
        }
        seen.add(e);
        chips.push(e);
      }
    }
  }
  const leaf = chips.filter((e) => !chips.some((o) => o !== e && e.contains(o)));
  const baseline = args.baselineMs ?? Number.POSITIVE_INFINITY;
  const tokens = args.expectedNames;
  const tokenHit = (u: string): boolean =>
    tokens.some((t) => t && u.toLowerCase().includes(t.toLowerCase()));
  let uploads = 0;
  let uploadsNamed = 0;
  try {
    const rs = performance
      .getEntriesByType("resource")
      .filter((r) => Number(r.startTime) >= baseline - 50);
    uploads = rs.filter(
      (r) => /upload|attachment|file|blob|drive|graph/i.test(r.name) || tokenHit(r.name),
    ).length;
    uploadsNamed = rs.filter((r) => {
      let decoded = r.name;
      try {
        decoded = decodeURIComponent(r.name);
      } catch {
        // ignore
      }
      return tokenHit(r.name) || tokenHit(decoded);
    }).length;
  } catch {
    // ignore
  }
  const rx = /一時的なチャット|一時チャット|temporary chat/i;
  let tempChat = false;
  for (const d of docs) {
    for (const e of Array.from(
      d.querySelectorAll('button,[role="button"],[role="switch"],[aria-pressed],[aria-checked]'),
    )) {
      const l = clean(
        (e.getAttribute("aria-label") || "") + " " + (e.textContent || ""),
      );
      if (
        l.length <= 120 &&
        rx.test(l) &&
        ["aria-pressed", "aria-checked", "aria-selected"].some(
          (a) => e.getAttribute(a) === "true",
        )
      ) {
        tempChat = true;
        break;
      }
    }
  }
  return {
    toasts,
    uploads,
    uploadsNamed,
    chipCount: leaf.length,
    tempChat,
    vis: document.visibilityState || "visible",
  };
}

/** Clear-KoseiResidualAttachments 忠実移植 */
export function domClearResidualAttachments(args: {
  listSelectors: string[];
  itemSelectors: string[];
}): { clicked: number; items: number } {
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    const d = e.ownerDocument;
    const w = d.defaultView;
    if (!w) return true;
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    if (!(d.visibilityState === "hidden" || w.innerWidth === 0 || w.innerHeight === 0)) {
      return false;
    }
    return true;
  };
  const semanticItemSel = '[data-overflow-item="true"][aria-label]';
  const isItem = (e: Element | null): boolean => {
    if (!e || !e.matches) return false;
    try {
      if (e.matches(semanticItemSel)) return true;
      return !e.querySelector(semanticItemSel);
    } catch {
      return false;
    }
  };
  let list: Element | null = null;
  for (const s of args.listSelectors) {
    let a: Element[] = [];
    try {
      a = Array.from(document.querySelectorAll(s)).filter(visible);
    } catch {
      // invalid selector
    }
    if (a.length) {
      list = a[a.length - 1];
      break;
    }
  }
  if (!list) return { clicked: 0, items: 0 };
  const items: Element[] = [];
  const seenItems = new Set<Element>();
  for (const s of args.itemSelectors) {
    if (!s) continue;
    let found: Element[] = [];
    try {
      found = Array.from(list.querySelectorAll(s)).filter((e) => isItem(e) && visible(e));
    } catch {
      // invalid selector
    }
    for (const e of found) {
      if (seenItems.has(e)) continue;
      seenItems.add(e);
      items.push(e);
    }
  }
  const buttons: HTMLElement[] = [];
  const seenButtons = new Set<Element>();
  for (const item of items) {
    let found: HTMLElement[] = [];
    try {
      found = Array.from(
        item.querySelectorAll(
          '.fai-BebopAttachment__dismissButton,button[aria-label*="削除"],button[aria-label*="remove" i],button[aria-label*="dismiss" i]',
        ),
      ).filter(visible);
    } catch {
      // invalid selector
    }
    for (const b of found) {
      if (seenButtons.has(b)) continue;
      seenButtons.add(b);
      buttons.push(b);
    }
  }
  buttons.forEach((b) => b.click());
  return { clicked: buttons.length, items: items.length };
}

/** file input 要素探索（Runtime.callFunctionOn returnByValue=false + DOM.requestNode 用） */
export function domFindFileInput(args: {
  selectors: string[];
  onlyUnseen?: boolean;
}): Element | null {
  const docs: Document[] = [document];
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      // ignore
    }
  }
  if (args.onlyUnseen) {
    for (const d of docs) {
      const list = Array.from(d.querySelectorAll<HTMLInputElement>('input[type="file"]')).filter(
        (e) => !e.hasAttribute("data-allin-seen") && !e.disabled,
      );
      if (list.length) return list[list.length - 1];
    }
    return null;
  }
  for (const d of docs) {
    for (const s of args.selectors) {
      try {
        const el = d.querySelector(s);
        if (el) return el;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

export interface ModelMenuItem {
  label: string;
  subText: string;
  testId: string;
  trigger: boolean;
  checked: boolean;
  disabled: boolean;
}

export interface ModelMenuState {
  present: boolean;
  open: boolean;
  animating: boolean;
  current: string;
  items: ModelMenuItem[];
}

export interface ModelMenuStepArgs {
  op: "read" | "open" | "pick" | "enter" | "right" | "escape" | "toggleClose";
  label: string;
  testId?: string;
  personal?: boolean;
  expires: number;
  origin: string;
  surfaceHosts?: readonly string[];
  sel: string;
  sels?: string[];
  itemSelector?: string;
}

/** $script:AllinModelDom 忠実移植 */
export function domModelMenuStep(args: ModelMenuStepArgs): ModelMenuState {
  let originOk: boolean;
  try {
    const want = new URL(args.origin);
    const hosts = args.surfaceHosts ?? [];
    originOk =
      location.origin !== "null" &&
      want.origin !== "null" &&
      (location.origin === want.origin ||
        (location.protocol === "https:" &&
          want.protocol === "https:" &&
          location.port === "" &&
          want.port === "" &&
          hosts.includes(location.hostname) &&
          hosts.includes(want.hostname)));
  } catch {
    originOk = false;
  }
  if (!originOk || Date.now() > args.expires) {
    throw new Error("model selection expired");
  }
  const docs: Document[] = [document];
  for (let idx = 0; idx < docs.length; idx++) {
    for (const f of Array.from(docs[idx].querySelectorAll("iframe"))) {
      try {
        if (f.contentDocument && !docs.includes(f.contentDocument)) {
          docs.push(f.contentDocument);
        }
      } catch {
        // ignore
      }
    }
  }
  const switcherSels =
    args.sels && args.sels.length > 0 ? args.sels : [args.sel || "#gptModeSwitcher"];
  let btn: HTMLElement | null = null;
  for (const doc of docs) {
    for (const s of switcherSels) {
      try {
        btn = doc.querySelector<HTMLElement>(s);
      } catch {
        btn = null;
      }
      if (btn) break;
    }
    if (!btn) {
      btn =
        Array.from(doc.querySelectorAll<HTMLElement>('button[aria-haspopup="menu"]')).find((x) =>
          /モデル|model/i.test(x.getAttribute("aria-label") || ""),
        ) ?? null;
    }
    if (btn) break;
  }
  if (!btn) {
    const modelRx = /モデル|model|GPT|Claude|自動|Auto/i;
    const skipRx =
      /添付|attach|ファイル|file|upload|アップロード|plugin|プラグイン|新しいチャット|new chat|履歴|history|サイドバー|sidebar|ナビゲーション|navigation|アカウント|account|プロフィール|profile|設定|settings|共有|share/i;
    const inNav = (x: Element): boolean =>
      Boolean(
        x.closest(
          'nav,aside,[role="navigation"],[role="complementary"],[aria-label*="sidebar" i],[aria-label*="サイドバー"]',
        ),
      );
    const wide =
      'button[aria-haspopup="menu"],button[aria-haspopup="listbox"],button[aria-haspopup="true"],[role="combobox"]';
    for (const doc of docs) {
      btn =
        Array.from(doc.querySelectorAll<HTMLElement>(wide)).find((x) => {
          const aria = (x.getAttribute("aria-label") || "").trim();
          const shown = (x.innerText || x.textContent || "").replace(/\s+/g, " ").trim();
          const hint = aria + " " + shown;
          if (skipRx.test(hint) || inNav(x)) return false;
          return modelRx.test(aria) || (shown.length > 0 && shown.length <= 40 && modelRx.test(shown));
        }) ?? null;
      if (btn) break;
    }
  }
  if (!btn) {
    return { present: false, open: false, animating: false, current: "", items: [] };
  }
  const d = btn.ownerDocument;
  const w = d.defaultView;
  const norm = (s: string | null | undefined): string =>
    (s || "").replace(/\s+/g, " ").trim();
  const visible = (e: Element | null): e is HTMLElement => {
    if (!e) return false;
    if (!w) return true;
    const r = e.getBoundingClientRect();
    const cs = w.getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    if (r.width > 0 && r.height > 0) return true;
    if (d.hidden || !w.innerWidth || !w.innerHeight) {
      try {
        const elWithCv = e as HTMLElement & {
          checkVisibility?: (o: { visibilityProperty: boolean }) => boolean;
        };
        if (typeof elWithCv.checkVisibility === "function") {
          return elWithCv.checkVisibility({ visibilityProperty: true });
        }
      } catch {
        // ignore
      }
      return true;
    }
    return false;
  };
  const rootSel = args.personal
    ? '.fui-MenuPopover,.fui-Listbox,[data-portal-node] [role="menu"],[data-portal-node] [role="listbox"],[role="menu"],[role="listbox"]'
    : '.fui-MenuPopover,.fui-Listbox,[data-portal-node] [role="menu"],[data-portal-node] [role="listbox"],[role="listbox"]';
  const ariaExp = btn.getAttribute("aria-expanded");
  const rawRoots = Array.from(d.querySelectorAll(rootSel)).filter(visible);
  if (ariaExp === "false") {
    for (const r of rawRoots) r.setAttribute("data-allin-foreign", "1");
  }
  const roots = rawRoots.filter((r) => r.getAttribute("data-allin-foreign") !== "1");
  const animating = roots.some((r) => {
    const elWithAnim = r as HTMLElement & {
      getAnimations?: (o: { subtree: boolean }) => Array<{ playState: string }>;
    };
    return (
      typeof elWithAnim.getAnimations === "function" &&
      elWithAnim.getAnimations({ subtree: true }).some((a) => a && a.playState === "running")
    );
  });
  const selector =
    args.itemSelector ||
    '[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[role="option"]';
  const benignNotice =
    /usage\s*limits?\s*apply|利用上限(?:あり|があります|が適用)|使用量の上限(?:あり|があります|が適用)/gi;
  const unavailable =
    /上限に達し|制限に達し|上限を超え|上限に到達|(?:^|[\s:：([（])(?:利用上限|使用量の上限)(?:$|[\s)）】\]])|残り\s*0(?![.\d])\s*(?:回|件|$)|現在利用できません|一時的に利用不可|利用できなくなりました|limit\s*reached|reached\s+(?:your|the)\s+.*limit|exceeded.*limit|usage\s*limit(?!\s*s?\s*apply)|out\s*of\s*(?:messages|uses|quota|capacity)|no\s+(?:messages|uses)\s+left|(?:currently\s+|temporarily\s+|^|\bmodel\s+)unavailable(?!\s+in\b)|temporarily\s*disabled/i;
  const disabledClass = /(?:^|[\s_-])disabled(?:$|[\s_-])|fui-MenuItem--disabled|is-disabled/i;
  const entries: Array<{
    el: HTMLElement;
    root: HTMLElement;
    totalInRoot: number;
    maxOp: number;
    rootOpacity: number;
    rootPe: string;
  }> = [];
  for (const r of roots) {
    let rItems: HTMLElement[];
    try {
      rItems = Array.from(r.querySelectorAll(selector)).filter(visible);
    } catch {
      rItems = [];
    }
    const rootCs = w ? w.getComputedStyle(r) : ({ opacity: "1", pointerEvents: "auto" } as CSSStyleDeclaration);
    const rootOpacity = rootCs.opacity === "" || rootCs.opacity == null ? 1 : +rootCs.opacity;
    const rootPe = rootCs.pointerEvents || "auto";
    let maxOp = 0;
    for (const el of rItems) {
      const opVal = w ? +w.getComputedStyle(el).opacity : 1;
      if (!Number.isNaN(opVal) && opVal > maxOp) maxOp = opVal;
    }
    for (const el of rItems) {
      if (!entries.some((x) => x.el === el)) {
        entries.push({ el, root: r, totalInRoot: rItems.length, maxOp, rootOpacity, rootPe });
      }
    }
  }
  if (args.itemSelector && entries.length === 0 && ariaExp !== "false") {
    let directItems: HTMLElement[];
    try {
      directItems = Array.from(d.querySelectorAll(args.itemSelector)).filter(visible);
    } catch {
      directItems = [];
    }
    for (const el of directItems) {
      entries.push({
        el,
        root: d.body || el,
        totalInRoot: directItems.length,
        maxOp: 1,
        rootOpacity: 1,
        rootPe: "auto",
      });
    }
  }
  const isDisabled = (entry: {
    el: HTMLElement;
    root: HTMLElement;
    totalInRoot: number;
    maxOp: number;
    rootOpacity: number;
    rootPe: string;
  }): boolean => {
    const { el, root, totalInRoot, maxOp, rootOpacity, rootPe } = entry;
    const sub = el.querySelector<HTMLElement>(".fai-CapabilityPickerMenuItem__subText");
    const primary = el.querySelector<HTMLElement>(
      ".fai-CapabilityPickerMenuItem__primaryContentWrapper,.fui-MenuItem__content > span:first-child",
    );
    const textHint = (sub ? sub.innerText || sub.textContent : primary ? "" : el.textContent) || "";
    const rawHints = [
      textHint,
      ...["aria-label", "title", "aria-description"].map((k) => el.getAttribute(k) || ""),
    ]
      .join(" ")
      .replace(benignNotice, " ");
    if (unavailable.test(rawHints)) return true;
    for (let n: HTMLElement | null = el; n && n !== root; n = n.parentElement) {
      if ((n as HTMLElement & { inert?: boolean }).inert || n.hasAttribute("inert")) return true;
      if (
        (n as HTMLButtonElement).disabled ||
        n.hasAttribute("disabled") ||
        n.matches('[aria-disabled="true"],[data-disabled="true"]') ||
        disabledClass.test(String(n.className || ""))
      ) {
        return true;
      }
      if (n !== el && !n.matches(selector + ',button,[role="button"]')) continue;
      if (w) {
        const cs = w.getComputedStyle(n);
        if ((cs.pointerEvents === "none" && rootPe !== "none") || cs.cursor === "not-allowed") {
          return true;
        }
        const opVal = +cs.opacity;
        if (
          !animating &&
          rootOpacity >= 0.85 &&
          opVal > 0 &&
          opVal < 0.65 &&
          (totalInRoot <= 1 || maxOp >= 0.85)
        ) {
          return true;
        }
      }
    }
    return false;
  };
  const nodes = entries.map((x) => x.el);
  const primarySel = args.personal
    ? ".fai-CapabilityPickerMenuItem__primaryContentWrapper,.fui-MenuItem__content > span:first-child,.fui-MenuItemRadio__content > span:first-child,.fui-MenuItemRadio__content > div:first-child"
    : ".fai-CapabilityPickerMenuItem__primaryContentWrapper,.fui-MenuItem__content > span:first-child";
  const rows: ModelMenuItem[] = entries.map((entry) => {
    const e = entry.el;
    const primary = e.querySelector<HTMLElement>(primarySel);
    const sub = e.querySelector<HTMLElement>(".fai-CapabilityPickerMenuItem__subText");
    return {
      label: norm(
        (primary && (primary.innerText || primary.textContent)) ||
          (e.innerText || e.textContent || "").split("\n")[0] ||
          e.getAttribute("aria-label"),
      ),
      subText: norm(sub ? sub.innerText || sub.textContent : ""),
      testId: args.personal
        ? e.getAttribute("data-testid") || e.getAttribute("data-test-id") || ""
        : e.getAttribute("data-test-id") || "",
      trigger:
        !args.personal &&
        ["menu", "true", "listbox"].includes(e.getAttribute("aria-haspopup") || ""),
      checked: e.matches('[aria-checked="true"],[aria-selected="true"]'),
      disabled: isDisabled(entry),
    };
  });
  const hasMenuItems = args.itemSelector ? entries.length > 0 : roots.length > 0;
  const isOpen = hasMenuItems || ariaExp === "true";
  const click = (e: HTMLElement): void => {
    if (typeof e.focus === "function") e.focus({ preventScroll: true });
    if (w && w.MouseEvent) {
      for (const type of [
        "pointerover",
        "mouseover",
        "pointerdown",
        "mousedown",
        "pointerup",
        "mouseup",
        "click",
      ]) {
        const Ctor = type.startsWith("pointer")
          ? (w as Window & { PointerEvent?: typeof MouseEvent }).PointerEvent ?? w.MouseEvent
          : w.MouseEvent;
        if (Ctor) {
          e.dispatchEvent(
            new Ctor(type, { bubbles: true, cancelable: true, view: w, button: 0 }),
          );
        }
      }
    } else {
      e.click();
    }
  };
  if (args.op === "open" && !hasMenuItems) {
    for (const r of rawRoots) r.setAttribute("data-allin-foreign", "1");
    click(btn);
  }
  if (args.op === "escape" && isOpen) {
    const target = d.activeElement || btn;
    if (w?.KeyboardEvent) {
      for (const type of ["keydown", "keyup"]) {
        target.dispatchEvent(
          new w.KeyboardEvent(type, {
            key: "Escape",
            code: "Escape",
            keyCode: 27,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
    }
  }
  if (args.op === "toggleClose" && (ariaExp === "true" || (ariaExp === null && hasMenuItems))) {
    click(btn);
  }
  if (args.op === "pick" || args.op === "enter" || args.op === "right") {
    const i = args.personal
      ? rows.findIndex(
          (x) =>
            !x.disabled &&
            ((Boolean(args.testId) && x.testId === args.testId) ||
              (Boolean(args.label) && x.label === args.label)),
        )
      : rows.findIndex((x) => x.label === args.label && !x.disabled);
    if (i >= 0) {
      if (args.op === "pick") {
        click(nodes[i]);
      } else {
        const key = args.op === "enter" ? "Enter" : "ArrowRight";
        const el = nodes[i];
        if (typeof el.focus === "function") el.focus();
        if (w?.KeyboardEvent) {
          for (const type of ["keydown", "keyup"]) {
            el.dispatchEvent(
              new w.KeyboardEvent(type, {
                key,
                code: key,
                keyCode: args.op === "enter" ? 13 : 39,
                bubbles: true,
                cancelable: true,
              }),
            );
          }
        }
      }
    }
  }
  return {
    present: true,
    open: isOpen,
    animating,
    current: norm(btn.innerText || btn.textContent || btn.getAttribute("aria-label")),
    items: rows,
  };
}

/** 作業領域（screen.avail*）を取得するページ内関数 */
export function domReadWorkArea(): {
  left: number;
  top: number;
  width: number;
  height: number;
} {
  const s = screen as Screen & { availLeft?: number; availTop?: number };
  return {
    left: typeof s.availLeft === "number" ? s.availLeft : 0,
    top: typeof s.availTop === "number" ? s.availTop : 0,
    width: typeof s.availWidth === "number" && s.availWidth > 0 ? s.availWidth : 1280,
    height: typeof s.availHeight === "number" && s.availHeight > 0 ? s.availHeight : 720,
  };
}

/** 送信先 origin / 同一 Copilot 面一致確認 */
export function domVerifyOrigin(
  configuredUrl: string,
  surfaceHosts: readonly string[] = [],
): { ok: boolean; origin: string } {
  try {
    const want = new URL(configuredUrl);
    const ok =
      location.origin !== "null" &&
      want.origin !== "null" &&
      (location.origin === want.origin ||
        (location.protocol === "https:" &&
          want.protocol === "https:" &&
          location.port === "" &&
          want.port === "" &&
          surfaceHosts.includes(location.hostname) &&
          surfaceHosts.includes(want.hostname)));
    return { ok, origin: location.origin };
  } catch {
    return { ok: false, origin: location.origin };
  }
}

/** performance.now() 取得 */
export function domPerformanceNow(): number {
  return typeof performance !== "undefined" ? performance.now() : 0;
}
