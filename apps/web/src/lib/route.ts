/** ハッシュルーティング（`#/t/<id>`・`#/memory`・`#/settings`。F5 後も同じ場所に戻る） */

export type Route =
  | { view: "chat"; threadId: string | null }
  | { view: "memory" }
  | { view: "settings" };

export function parseRoute(hash: string): Route {
  const h = hash.replace(/^#/, "");
  const parts = h.split("/").filter(Boolean);
  if (parts[0] === "memory") return { view: "memory" };
  if (parts[0] === "settings") return { view: "settings" };
  if (parts[0] === "t" && parts[1]) {
    let id = parts[1];
    try {
      id = decodeURIComponent(parts[1]);
    } catch {
      /* 壊れたエスケープはそのまま扱う */
    }
    return { view: "chat", threadId: id };
  }
  return { view: "chat", threadId: null };
}

export function formatRoute(route: Route): string {
  switch (route.view) {
    case "memory":
      return "#/memory";
    case "settings":
      return "#/settings";
    case "chat":
      return route.threadId ? `#/t/${encodeURIComponent(route.threadId)}` : "#/";
  }
}

/** 起動 URL のフラグメントに載った一度きりトークン（`#token=…`）を取り出す */
export function tokenFromHash(hash: string): string | null {
  const h = hash.replace(/^#/, "");
  if (!h.includes("token=")) return null;
  const params = new URLSearchParams(h.startsWith("/") ? h.slice(h.indexOf("?") + 1) : h);
  const t = params.get("token");
  return t && t.length > 0 ? t : null;
}
