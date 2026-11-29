import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { Settings } from "@hub/contracts";
import { CDP, profileDir } from "./client";
import { Fault } from "../db/store";

export async function openWorkspace(edge: string, settings: Settings) {
  const urls = [settings.automation ? settings.copilotUrl : "", settings.site].filter(Boolean);
  const launch = (pages: string[]) => spawn(edge, [
    "--user-data-dir=" + profileDir(),
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=" + settings.cdpPort,
    "--enable-automation", "--no-first-run",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling", "--disable-features=CalculateNativeWinOcclusion",
    "--new-window", ...pages,
  ], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  const refused = (error: unknown) =>
    (error as {cause?: {code?: string}})?.cause?.code === "ECONNREFUSED";
  let targets;
  try {
    targets = await CDP.targets(settings);
  } catch (error) {
    if (!refused(error)) throw error;
    launch(urls);
    for (let attempt = 0; attempt < 30; attempt++) {
      await delay(400);
      try {
        await CDP.targets(settings);
        return;
      } catch (error) {
        if (!refused(error)) throw error;
      }
    }
    throw new Fault("CDP_OFFLINE");
  }
  const missing = urls.filter((url) => {
    const matches = CDP.matches(targets, url);
    if (matches.length > 1) throw new Fault("DUPLICATE_TABS");
    return !matches.length;
  });
  if (missing.length) launch(missing);
}
