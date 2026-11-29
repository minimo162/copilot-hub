import { PanelRight, Share2, Monitor, Database, FileText } from "lucide-react";
import type { Run, Conflict, Proposal, FileEntry } from "@hub/contracts";
import { label } from "../runtime/labels";
import { roles } from "../chat/Conversation";
import { DiffCard, type Act } from "../panes/Cards";
export interface Health {
  demoReady: boolean;
  cdp: string;
  target: string;
  queue: number;
  flowLastSuccess: number | null;
}
export function Inspector({
  r,
  health,
  diffs,
  tree,
  act,
}: {
  r?: Omit<Run, "prompt">;
  health?: Health;
  diffs: (Proposal | Conflict)[];
  tree: { files: Omit<FileEntry, "text">[] };
  act: Act;
}) {
  return (
    <aside className="inspector">
      <header>
        <PanelRight />
        インスペクター
      </header>
      <section>
        <h3>
          <Share2 />
          パイプライン
        </h3>
        {(r?.mode === "reviewed"
          ? [
              "plan",
              "implement",
              "review",
              "decide",
              ...(r?.stage === "revise" ? ["revise"] : []),
            ]
          : ["single"]
        ).map((k) => (
          <div className={"step " + (r?.stage === k ? "active" : "")} key={k}>
            <i />
            {roles[k]}
            <small>
              {r?.outputs[k]
                ? "完了"
                : r?.stage === k
                  ? label(r.status)
                  : "待機"}
            </small>
          </div>
        ))}
        <small>試行回数 {r?.attempt ?? 0}</small>
      </section>
      <section>
        <h3>
          <Monitor />
          接続状態
        </h3>
        <p>
          CDP <b>{health?.cdp ?? "未接続"}</b>
        </p>
        {health?.target && <small>{health.target}</small>}
        <p>
          フロー最終成功{" "}
          <b>
            {health?.flowLastSuccess
              ? new Date(health.flowLastSuccess).toLocaleString()
              : "未実行"}
          </b>
        </p>
      </section>
      <section>
        <h3>
          <Database />
          参照した記憶
        </h3>
        {r?.memory.length ? (
          r.memory.map((m) => (
            <div className="source" key={m.name}>
              <FileText />
              {m.name.split("/").pop()}
              <small>
                {m.date.slice(0, 10)} · {m.lines} 行
              </small>
            </div>
          ))
        ) : (
          <small>実行時に参照した版を表示します</small>
        )}
      </section>
      {diffs.map((d) => (
        <section key={d.id}>
          <small>
            {tree.files.find((f) => f.id === d.fileId)?.name ??
              ("name" in d ? d.name : "")}
          </small>
          <DiffCard item={d} act={act} />
        </section>
      ))}
    </aside>
  );
}
