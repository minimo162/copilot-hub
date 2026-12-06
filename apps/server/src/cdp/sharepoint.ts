import { setTimeout as delay } from "node:timers/promises";
import type { Settings, SyncInitFoldersResponse } from "@hub/contracts";
import { Fault } from "../db/store";
import { allowedName } from "../memory/paths";
import type { CDP } from "./client";

interface Reply {
  status: number;
  text: string;
  etag?: string;
  retry?: string;
  auth?: boolean;
}

// This function executes in the registered site tab. Browser credentials stay there.
async function siteRequest(
  site: string,
  account: string,
  endpoint: string,
  method: string,
  body: string | null,
  extra: Record<string, string>,
): Promise<Reply> {
  const base = new URL(site);
  if (
    location.origin !== base.origin ||
    !(
      location.pathname === base.pathname.replace(/\/$/, "") ||
      location.pathname.startsWith(base.pathname.replace(/\/$/, "") + "/")
    )
  ) {
    return { status: 401, text: "", auth: true };
  }
  const url = site.replace(/\/$/, "") + "/_api/";
  const send = async (path: string, init: RequestInit = {}) =>
    fetch(url + path, {
      ...init,
      redirect: "manual",
      credentials: "same-origin",
      headers: { Accept: "application/json;odata=nometadata", ...init.headers },
    });
  const auth = (r: Response) =>
    r.type === "opaqueredirect" ||
    r.status === 401 ||
    (r.status === 403 &&
      ["www-authenticate", "x-forms_based_auth_required"].some((h) =>
        r.headers.has(h),
      ));
  const user = await send("web/currentuser?$select=Email");
  if (!user.ok || auth(user)) {
    return {
      status: user.status,
      text: "",
      auth: auth(user),
      retry: user.headers.get("retry-after") ?? undefined,
    };
  }
  if (String((await user.json()).Email).toLowerCase() !== account.toLowerCase()) {
    return { status: 403, text: "ACCOUNT_MISMATCH" };
  }
  const headers: Record<string, string> = { ...extra };
  const tab = window as Window & {
    hubDigest?: { site: string; account: string; until: number; value: string };
  };
  for (let i = 0; i < 2; i++) {
    if (method !== "GET") {
      let d = tab.hubDigest;
      if (
        !d ||
        d.site !== site ||
        d.account !== account ||
        d.until <= Date.now() ||
        i
      ) {
        const r = await send("contextinfo", { method: "POST" });
        if (!r.ok || auth(r)) {
          return {
            status: r.status,
            text: "",
            auth: auth(r),
            retry: r.headers.get("retry-after") ?? undefined,
          };
        }
        const data = await r.json();
        d = {
          site,
          account,
          until:
            Date.now() + Math.max(0, data.FormDigestTimeoutSeconds - 30) * 1000,
          value: data.FormDigestValue,
        };
        tab.hubDigest = d;
      }
      headers["X-RequestDigest"] = d.value;
    }
    const r = await send(endpoint, {
      method,
      body: method === "GET" ? undefined : (body ?? undefined),
      headers,
    });
    const text = auth(r) ? "" : await r.text();
    if (
      !i &&
      method !== "GET" &&
      r.status === 403 &&
      !auth(r) &&
      /security validation|-2130575251/i.test(text)
    ) {
      continue;
    }
    return {
      status: r.status,
      text,
      auth: auth(r),
      etag: r.headers.get("etag") ?? undefined,
      retry: r.headers.get("retry-after") ?? undefined,
    };
  }
  return { status: 403, text: "" };
}

/** OData パラメータエイリアス用の文字列リテラル化（`'` は `''` に二重化し、全特殊文字を percent-encode） */
export function quoteODataParam(value: string): string {
  return (
    "'" +
    encodeURIComponent(value.replaceAll("'", "''")).replaceAll("'", "%27") +
    "'"
  );
}

/** v1.0.0 で初期化する SharePoint メモリフォルダ（CONTRACT §8.5） */
export const memoryFolders = [
  "canonical",
  "inbox",
  "archive",
  "archive/versions",
] as const;

/** 既存環境に残存しうる旧フォルダ（同期時に存在すれば取り込む。initFolders では作成しない） */
export const legacySyncFolders = [
  "curator",
  "curator/references",
  "curator/reports",
] as const;

export interface SharePointClient {
  initFolders(): Promise<SyncInitFoldersResponse>;
  read(name: string): Promise<{ etag: string; text: string }>;
  write(name: string, text: string, etag: string): Promise<Reply>;
  names(folder: string, skip?: (name: string) => void): Promise<string[]>;
}

export class SP implements SharePointClient {
  constructor(
    public tab: Pick<CDP, "call" | "command">,
    public s: Settings,
  ) {}

  async request(
    path: string,
    method = "GET",
    body?: string,
    headers: Record<string, string> = {},
  ): Promise<Reply> {
    for (let n = 0; n < 2; n++) {
      const r = await this.tab.call<Reply>(
        siteRequest,
        this.s.site,
        this.s.account,
        path,
        method,
        body ?? null,
        headers,
      );
      if (r.auth) {
        if (n) throw new Fault("AUTH_REQUIRED", 401);
        await this.tab.command("Page.reload");
        await delay(2000);
        continue;
      }
      if (r.status === 429 || r.status === 503) {
        const wait =
          Number(r.retry) ||
          Math.max(1, (Date.parse(r.retry ?? "") - Date.now()) / 1000) ||
          30;
        throw new Fault("RETRY_AFTER", 503, wait);
      }
      if (r.status === 403) {
        throw new Fault(
          r.text === "ACCOUNT_MISMATCH" ? "ACCOUNT_MISMATCH" : "SP_FORBIDDEN",
          403,
        );
      }
      if (r.status >= 400 || !r.status) {
        throw new Fault(
          `SP_${r.status}`,
          r.status === 404 ? 404 : r.status === 412 ? 409 : 503,
        );
      }
      return r;
    }
    throw new Fault("AUTH_REQUIRED", 401);
  }

  libraryRoot(): string {
    return (
      decodeURIComponent(new URL(this.s.site).pathname).replace(/\/$/, "") +
      "/" +
      this.s.library
    );
  }

  root(): string {
    return [this.libraryRoot(), this.s.baseFolder].filter(Boolean).join("/");
  }

  async initFolders(): Promise<SyncInitFoldersResponse> {
    const exists = async (path: string): Promise<boolean> => {
      try {
        const endpoint =
          "web/GetFolderByServerRelativePath(decodedurl=@a1)?@a1=" +
          quoteODataParam(path) +
          "&$select=Exists,Name";
        const result = await this.request(endpoint);
        return JSON.parse(result.text).Exists === true;
      } catch (error) {
        if (error instanceof Fault && error.code === "SP_404") return false;
        throw error;
      }
    };

    let parent = this.libraryRoot();
    if (!(await exists(parent))) throw new Fault("SP_404", 404);

    const created: string[] = [];
    const existing: string[] = [];
    const paths: string[] = [];
    for (const part of this.s.baseFolder.split("/").filter(Boolean)) {
      parent += "/" + part;
      paths.push(parent);
    }
    paths.push(...memoryFolders.map((name) => `${this.root()}/${name}`));

    for (const path of paths) {
      if (await exists(path)) {
        existing.push(path);
        continue;
      }
      try {
        const endpoint =
          "web/Folders/AddUsingPath(decodedurl=@a1)?@a1=" +
          quoteODataParam(path);
        await this.request(endpoint, "POST");
        created.push(path);
      } catch (error) {
        if (
          !(
            error instanceof Fault &&
            (error.code === "SP_409" || error.code === "SP_500")
          )
        ) {
          throw error;
        }
        if (!(await exists(path))) throw error;
        existing.push(path);
      }
    }
    return { root: this.root(), created, existing };
  }

  path(name: string): string {
    if (!allowedName(name)) throw new Fault("INVALID_PATH", 422);
    return `${this.root()}/${name}`;
  }

  async read(name: string): Promise<{ etag: string; text: string }> {
    const encoded = quoteODataParam(this.path(name));
    const metaEndpoint = `web/GetFileByServerRelativePath(decodedurl=@a1)?@a1=${encoded}&$select=ETag`;
    const valueEndpoint = `web/GetFileByServerRelativePath(decodedurl=@a1)/$value?@a1=${encoded}`;
    for (let n = 0; n < 2; n++) {
      const meta = async (): Promise<string> =>
        String(JSON.parse((await this.request(metaEndpoint)).text).ETag ?? "");
      const etag = await meta();
      if (!etag || etag === "*") throw new Fault("ETAG_REQUIRED");
      const text = (await this.request(valueEndpoint)).text;
      if ((await meta()) === etag) return { etag, text };
    }
    throw new Fault("REMOTE_CHANGED");
  }

  async write(name: string, text: string, etag: string): Promise<Reply> {
    const p = this.path(name);
    const i = p.lastIndexOf("/");
    if (etag === "*") throw new Fault("ETAG_REQUIRED");
    if (etag) {
      const endpoint =
        "web/GetFileByServerRelativePath(decodedurl=@a1)/$value?@a1=" +
        quoteODataParam(p);
      return this.request(endpoint, "POST", text, {
        "If-Match": etag,
        "X-HTTP-Method": "PUT",
      });
    }
    const dir = p.slice(0, i);
    const fileName = p.slice(i + 1);
    const endpoint =
      "web/GetFolderByServerRelativePath(decodedurl=@a1)/Files/AddUsingPath(decodedurl=@a2,overwrite=false)?@a1=" +
      quoteODataParam(dir) +
      "&@a2=" +
      quoteODataParam(fileName);
    return this.request(endpoint, "POST", text);
  }

  async names(
    folder: string,
    skip: (name: string) => void = () => {},
  ): Promise<string[]> {
    const p = `${this.root()}/${folder}`;
    const names: string[] = [];
    let endpoint =
      "web/GetFolderByServerRelativePath(decodedurl=@a1)/Files?@a1=" +
      quoteODataParam(p) +
      "&$select=Name";
    while (endpoint) {
      const data = JSON.parse((await this.request(endpoint)).text);
      const rows: unknown[] = Array.isArray(data?.value) ? data.value : [];
      for (const row of rows) {
        const rowName =
          row && typeof row === "object" && "Name" in row
            ? (row as { Name?: unknown }).Name
            : undefined;
        const n = `${folder}/${typeof rowName === "string" ? rowName : ""}`;
        if (
          typeof rowName === "string" &&
          !rowName.includes("/") &&
          allowedName(n)
        ) {
          names.push(n);
        } else {
          skip(n);
        }
      }
      const more: unknown = data["odata.nextLink"] ?? data["@odata.nextLink"];
      const base = this.s.site.replace(/\/$/, "") + "/_api/";
      if (more != null) {
        if (typeof more !== "string" || !more.startsWith(base)) {
          throw new Fault("INVALID_PAGE");
        }
        endpoint = more.slice(base.length);
      } else {
        endpoint = "";
      }
    }
    return names;
  }
}
