import type { Settings } from "@hub/contracts";
import { allowedName } from "../memory/library";
import { CDP } from "./client";
import { Fault } from "../db/store";
import { setTimeout as delay } from "node:timers/promises";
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
  body: string | undefined,
  extra: Record<string, string>,
): Promise<Reply> {
  const base = new URL(site);
  if (
    location.origin !== base.origin ||
    !(
      location.pathname === base.pathname.replace(/\/$/, "") ||
      location.pathname.startsWith(base.pathname.replace(/\/$/, "") + "/")
    )
  )
    return { status: 401, text: "", auth: true };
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
  if (!user.ok || auth(user))
    return {
      status: user.status,
      text: "",
      auth: auth(user),
      retry: user.headers.get("retry-after") ?? undefined,
    };
  if (String((await user.json()).Email).toLowerCase() !== account.toLowerCase())
    return { status: 403, text: "ACCOUNT_MISMATCH" };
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
        if (!r.ok || auth(r))
          return {
            status: r.status,
            text: "",
            auth: auth(r),
            retry: r.headers.get("retry-after") ?? undefined,
          };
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
      body: method === "GET" ? undefined : body,
      headers,
    });
    const text = auth(r) ? "" : await r.text();
    if (
      !i &&
      method !== "GET" &&
      r.status === 403 &&
      !auth(r) &&
      /security validation|-2130575251/i.test(text)
    )
      continue;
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
const quote = (s: string) =>
  "'" +
  encodeURIComponent(s.replaceAll("'", "''")).replaceAll("'", "%27") +
  "'";
export const memoryFolders = [
  "canonical", "inbox", "archive", "curator", "curator/references", "curator/reports",
] as const;
export class SP {
  constructor(
    public tab: CDP,
    public s: Settings,
  ) {}
  async request(
    path: string,
    method = "GET",
    body?: string,
    headers: Record<string, string> = {},
  ) {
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
      if (r.status === 403)
        throw new Fault(
          r.text === "ACCOUNT_MISMATCH" ? "ACCOUNT_MISMATCH" : "SP_FORBIDDEN",
          403,
        );
      if (r.status >= 400 || !r.status)
        throw new Fault(
          "SP_" + r.status,
          r.status === 404 ? 404 : r.status === 412 ? 409 : 503,
        );
      return r;
    }
    throw new Fault("AUTH_REQUIRED", 401);
  }
  libraryRoot() {
    return (
      decodeURIComponent(new URL(this.s.site).pathname).replace(/\/$/, "") +
      "/" +
      this.s.library
    );
  }
  root() {
    return [this.libraryRoot(), this.s.baseFolder].filter(Boolean).join("/");
  }
  async initFolders() {
    const folder = (path: string) =>
      "web/GetFolderByServerRelativePath(decodedUrl=" + quote(path) + ")";
    const exists = async (path: string) => {
      try {
        const result = await this.request(folder(path) + "?$select=Exists,Name");
        return JSON.parse(result.text).Exists === true;
      } catch (error) {
        if (error instanceof Fault && error.code === "SP_404") return false;
        throw error;
      }
    };
    let parent = this.libraryRoot();
    if (!(await exists(parent))) throw new Fault("SP_404", 404);
    const created: string[] = [], existing: string[] = [];
    const paths: string[] = [];
    for (const part of this.s.baseFolder.split("/").filter(Boolean)) {
      parent += "/" + part;
      paths.push(parent);
    }
    paths.push(...memoryFolders.map((name) => this.root() + "/" + name));
    for (const path of paths) {
      if (await exists(path)) {
        existing.push(path);
        continue;
      }
      try {
        await this.request("web/Folders/AddUsingPath(decodedUrl=" + quote(path) + ")", "POST");
        created.push(path);
      } catch (error) {
        if (!(error instanceof Fault && ["SP_409", "SP_500"].includes(error.code))) throw error;
        if (!(await exists(path))) throw error;
        existing.push(path);
      }
    }
    return { root: this.root(), created, existing };
  }
  path(name: string) {
    if (!allowedName(name)) throw new Fault("INVALID_PATH");
    return this.root() + "/" + name;
  }
  async read(name: string) {
    const path =
      "web/GetFileByServerRelativePath(decodedUrl=" +
      quote(this.path(name)) +
      ")";
    for (let n = 0; n < 2; n++) {
      const meta = async () =>
        JSON.parse((await this.request(path + "?$select=ETag")).text)
          .ETag as string;
      const etag = await meta();
      if (!etag || etag === "*") throw new Fault("ETAG_REQUIRED");
      const text = (await this.request(path + "/$value")).text;
      if ((await meta()) === etag) return { etag, text };
    }
    throw new Fault("REMOTE_CHANGED");
  }
  async write(name: string, text: string, etag: string) {
    const p = this.path(name),
      i = p.lastIndexOf("/");
    if (etag === "*") throw new Fault("ETAG_REQUIRED");
    return etag
      ? this.request(
          "web/GetFileByServerRelativePath(decodedUrl=" + quote(p) + ")/$value",
          "POST",
          text,
          { "If-Match": etag, "X-HTTP-Method": "PUT" },
        )
      : this.request(
          "web/GetFolderByServerRelativePath(decodedUrl=" +
            quote(p.slice(0, i)) +
            ")/Files/AddUsingPath(decodedUrl=" +
            quote(p.slice(i + 1)) +
            ",overwrite=false)",
          "POST",
          text,
        );
  }
  async names(folder: string, skip: (name: string) => void = () => {}) {
    const p = this.root() + "/" + folder;
    const names: string[] = [];
    let endpoint =
      "web/GetFolderByServerRelativePath(decodedUrl=" +
      quote(p) +
      ")/Files?$select=Name";
    while (endpoint) {
      const data = JSON.parse((await this.request(endpoint)).text);
      for (const row of data.value) {
        const n = folder + "/" + row.Name;
        if (
          typeof row.Name === "string" &&
          !row.Name.includes("/") &&
          allowedName(n)
        )
          names.push(n);
        else skip(n);
      }
      const more = data["odata.nextLink"] ?? data["@odata.nextLink"];
      const base = this.s.site.replace(/\/$/, "") + "/_api/";
      if (more && !String(more).startsWith(base))
        throw new Fault("INVALID_PAGE");
      endpoint = more ? more.slice(base.length) : "";
    }
    return names;
  }
  list = "web/lists/getbytitle('AgentToolQueue')/items";
  async lookup(id: string) {
    const { value } = JSON.parse(
      (await this.request(this.list + "?$filter=RequestId%20eq%20" + quote(id)))
        .text,
    );
    if (
      !Array.isArray(value) ||
      value.length > 1 ||
      (value.length && !value[0]?.RequestId)
    )
      throw new Fault("QUEUE_LOOKUP_INVALID");
    return value[0];
  }
  async submit(data: object) {
    return this.request(this.list, "POST", JSON.stringify(data), {
      "Content-Type": "application/json;odata=nometadata",
    });
  }
}
