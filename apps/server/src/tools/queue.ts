import { tool, type Tool, type Settings, type Approval } from "@hub/contracts";
import { Store, Fault, hash } from "../db/store";
import type { SP } from "../cdp/sharepoint";
export class ToolQueue {
  constructor(
    public db: Store,
    public catalog: Record<string, string[]>,
    private settings: () => Settings,
  ) {}
  validateTool(t: Tool) {
    const key =
      "channelKey" in t.args
        ? t.args.channelKey
        : "recipientKey" in t.args
          ? t.args.recipientKey
          : t.args.listKey;
    if (!this.catalog[t.name]?.includes(key))
      throw new Fault("DESTINATION_DENIED", 422);
  }
  toolHash(t: Tool, actor: string) {
    return hash(JSON.stringify([actor, t]));
  }
  saveApproval(a: Approval) {
    this.db.tx(() => {
      this.db.put("approval", a);
      this.db.event("tool.status", {
        ...a,
      });
    });
  }
  approve(
    id: string,
    action: string,
    v: number,
    h: string,
    replacement?: Tool,
  ) {
    const a = this.db.need<Approval>("approval", id);
    if (
      (action === "discard"
        ? a.status !== "needs_attention"
        : a.status !== "waiting_user") ||
      a.version !== v ||
      a.expectedHash !== h ||
      (!["reject", "discard"].includes(action) &&
        (a.expires <= Date.now() || a.executor !== this.settings().account))
    )
      throw new Fault("APPROVAL_CHANGED", 409, a);
    if (action === "revise") {
      const t = tool.parse(replacement);
      if (t.name !== a.tool.name) throw new Fault("TOOL_CHANGED");
      this.validateTool(t);
      a.tool = t;
      a.expectedHash = this.toolHash(t, a.executor);
    } else if (action === "approve") {
      if (!a.executor || !this.settings().site)
        throw new Fault("SETUP_REQUIRED");
      a.approved = Date.now();
      a.expires = a.approved + 21 * 60000;
      a.status = "queued";
    } else a.status = "rejected";
    a.version++;
    this.saveApproval(a);
    return a;
  }
  recheck(id: string) {
    const a = this.db.need<Approval>("approval", id);
    if (a.status !== "needs_attention") throw new Fault("INVALID_STATE");

    a.status = "queued";
    a.recheck = true;
    a.next = 0;
    this.saveApproval(a);
    return a;
  }
  async remote(a: Approval, sp: SP) {
    if (this.settings().account !== a.executor)
      throw new Fault("ACCOUNT_MISMATCH");
    let row = await sp.lookup(a.id);
    if (!row) {
      if (Date.now() >= a.expires) {
        a.status = "failed";
        a.result = "APPROVAL_EXPIRED";
        this.saveApproval(a);
        return;
      }
      a.submitted = true;
      this.saveApproval(a);
      try {
        await sp.submit({
          Title: a.id,
          RequestId: a.id,
          Tool: a.tool.name,
          ArgsJson: JSON.stringify(a.tool.args),
          PayloadHash: a.expectedHash,
          ExpiresAt: new Date(a.expires).toISOString(),
          Status: "Pending",
        });
      } catch (error) {
        if (
          error instanceof Fault &&
          [
            "RETRY_AFTER",
            "AUTH_REQUIRED",
            "SP_FORBIDDEN",
            "ACCOUNT_MISMATCH",
          ].includes(error.code)
        )
          throw error;
        row = await sp.lookup(a.id);
        // A confirmed miss is safe to retry on the next slot with the same unique RequestId.
      }
    }
    if (row) {
      if (
        row.RequestId !== a.id ||
        row.PayloadHash !== a.expectedHash ||
        this.toolHash(
          tool.parse({ name: row.Tool, args: JSON.parse(row.ArgsJson) }),
          a.executor,
        ) !== a.expectedHash
      )
        throw new Fault("PAYLOAD_CHANGED");
      a.remoteId = String(row.Id);
      if (["Succeeded", "Failed", "Unknown"].includes(row.Status)) {
        a.status = (
          {
            Succeeded: "done",
            Failed: "failed",
            Unknown: "needs_attention",
          } as Record<string, string>
        )[row.Status];
        a.result = String(row.ResultJson || row.ErrorCode || "").slice(
          0,
          64000,
        );
        this.db.tx(() => {
          if (a.status === "done")
            this.db.put("meta", { id: "flowSuccess", time: Date.now() });
          this.saveApproval(a);
        });
        return;
      }
    }
    a.status = "waiting_remote";
    a.next = Date.now() + (row ? 45000 : 25000);
    this.saveApproval(a);
  }
}
