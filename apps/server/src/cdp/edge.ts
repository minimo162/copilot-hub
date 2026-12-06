import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Settings } from "@hub/contracts";
import { CDP, isManagedTarget, profileDir, type Target } from "./client";
import { Fault } from "../db/store";

export function findEdgePath(): string | undefined {
  const env = process.env;
  const bases = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA].filter(
    (p): p is string => Boolean(p),
  );
  return bases
    .map((p) => join(p, "Microsoft", "Edge", "Application", "msedge.exe"))
    .find(existsSync);
}

function isConnRefused(error: unknown): boolean {
  if (typeof error !== "object" || error == null) return false;
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause !== "object" || cause == null) return false;
  return (cause as { code?: unknown }).code === "ECONNREFUSED";
}

export function buildEdgeLaunchArgs(
  settings: Settings,
  pages: string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return [
    "--user-data-dir=" + profileDir(),
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=" + String(settings.cdpPort),
    "--enable-automation",
    "--no-first-run",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-features=CalculateNativeWinOcclusion",
    ...(env.COPILOT_HUB_EDGE_DISABLE_EXTENSIONS === "1"
      ? ["--disable-extensions"]
      : []),
    "--new-window",
    ...pages,
  ];
}

export async function openWorkspace(
  edge: string,
  settings: Settings,
): Promise<void> {
  const urls = [
    settings.automation ? settings.copilotUrl : "",
    settings.site,
  ].filter(Boolean);
  const launch = (pages: string[]) =>
    spawn(edge, buildEdgeLaunchArgs(settings, pages), {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();

  let targets: Target[];
  try {
    targets = await CDP.targets(settings);
  } catch (error) {
    if (!isConnRefused(error)) throw error;
    launch(urls);
    for (let attempt = 0; attempt < 30; attempt++) {
      await delay(400);
      try {
        await CDP.targets(settings);
        return;
      } catch (retryError) {
        if (!isConnRefused(retryError)) throw retryError;
      }
    }
    throw new Fault("CDP_OFFLINE", 503);
  }

  const missing = urls.filter((url) => {
    const isCopilot = url === settings.copilotUrl;
    const matches = isCopilot
      ? CDP.matchesCopilot(targets, url, { excludeManaged: true })
      : CDP.matches(targets, url).filter((t) => !isManagedTarget(t.id));
    if (matches.length > 1) throw new Fault("DUPLICATE_TABS");
    return matches.length === 0;
  });
  if (missing.length) launch(missing);
}
