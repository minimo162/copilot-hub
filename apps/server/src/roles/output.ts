import { parseHTML } from "linkedom";
import { envelope } from "@hub/contracts";
const fence = String.fromCharCode(96).repeat(3);
export function validate(
  body: string,
  json: string | undefined,
  id: string,
  allowed: string[],
) {
  let payload;
  if (json && json.length <= 64000) {
    try {
      payload = JSON.parse(json);
    } catch {
      // An invalid terminal block has no executable actions.
    }
  }
  const data = envelope.safeParse(payload);
  const actions =
    data?.success &&
    data.data.run === id &&
    data.data.tool_calls.every((t) => allowed.includes(t.name))
      ? data.data
      : undefined;
  const discardedTools = !actions && Array.isArray(payload?.tool_calls) && payload.tool_calls.length > 0;
  return { body: body.trim(), actions, discardedTools };
}
export function fromText(text: string, id: string, allowed: string[]) {
  const lines = text.trimEnd().replace(/\r\n?/g, "\n").split("\n");
  let opening = -1,
    marker = "",
    lang = "",
    last = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (!marker) {
      opening = i;
      marker = m[1];
      lang = m[2].trim();
      last = -1;
    } else if (
      m[1][0] === marker[0] &&
      m[1].length >= marker.length &&
      !m[2].trim()
    ) {
      marker = "";
      last = i;
    }
  }
  if (last === lines.length - 1 && lang === "json")
    return validate(
      lines.slice(0, opening).join("\n"),
      lines.slice(opening + 1, -1).join("\n"),
      id,
      allowed,
    );
  return validate(text, undefined, id, allowed);
}
export function fromDOM(html: string, id: string, allowed: string[]) {
  const root = parseHTML(
    "<html><body><main></main></body></html>",
  ).document.querySelector("main")!;
  root.innerHTML = html;
  root
    .querySelectorAll("script,style,button,svg,img")
    .forEach((n) => n.remove());
  function terminal(el: typeof root): typeof root | null {
    const last = Array.from(el.childNodes)
      .reverse()
      .find((n) => n.nodeType === 1 || n.textContent?.trim());
    if (last?.nodeType !== 1) return null;
    const child = last as typeof root;
    return ["DIV", "SECTION", "ARTICLE"].includes(child.tagName)
      ? terminal(child)
      : child;
  }
  const end = terminal(root);
  const code =
    end?.tagName === "PRE" && end.firstElementChild?.tagName === "CODE"
      ? end.firstElementChild
      : null;
  const json = code?.classList.contains("language-json")
    ? (code.textContent ?? "")
    : undefined;
  if (json !== undefined) end?.remove();
  function md(n: Node): string {
    if (n.nodeType === 3) return n.textContent ?? "";
    const e = n as Element,
      t = e.tagName,
      inner = Array.from(n.childNodes).map(md).join("");
    if (/^H[1-6]$/.test(t))
      return "\n\n" + "#".repeat(Number(t[1])) + " " + inner + "\n\n";
    switch (t) {
      case "PRE": {
        const raw = e.textContent ?? "";
        const safe = fence.padEnd(
          Math.max(
            3,
            ...Array.from(raw.matchAll(/`+/g), (m) => m[0].length + 1),
          ),
          fence[0],
        );
        return (
          "\n\n" +
          safe +
          (e.firstElementChild?.className ?? "").replace("language-", "") +
          "\n" +
          raw +
          "\n" +
          safe +
          "\n\n"
        );
      }
      case "CODE":
        return "`" + inner + "`";
      case "STRONG":
      case "B":
        return "**" + inner + "**";
      case "EM":
        return "*" + inner + "*";
      case "LI":
        return (
          (e.parentElement?.tagName === "OL"
            ? Array.from(e.parentElement.children).indexOf(e) + 1 + ". "
            : "- ") +
          inner.trim() +
          "\n"
        );
      case "A": {
        const url = e.getAttribute("href") ?? "";
        return /^https?:\/\//i.test(url)
          ? "[" +
              inner +
              "](<" +
              url.replace(/[<>\s]/g, encodeURIComponent) +
              ">)"
          : inner;
      }
      case "BLOCKQUOTE":
        return (
          "\n\n" +
          inner
            .trim()
            .split("\n")
            .map((s) => "> " + s)
            .join("\n") +
          "\n\n"
        );
      case "BR":
        return "\n";
      case "P":
      case "DIV":
      case "UL":
      case "OL":
        return "\n\n" + inner.trim() + "\n\n";
      default:
        return inner;
    }
  }
  return validate(md(root as unknown as Node), json, id, allowed);
}
