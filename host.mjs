import { join } from "node:path";
import { mkdir, stat } from "node:fs/promises";
import { cardReport, gatewayInfo, privateDir, publish, readJSON, readSnapshot, remoteRows, snapshotOf } from "./quota.mjs";
import { reconcile, stateFile, withFileLock } from "./layout.mjs";

let started = false;

// An invocation of "magpie plugin list", and the temporary settings window
// used for layout changes, can also load plugins. Only the serving app polls.
export const Remotecard = async ({ directory }) => {
  if (started || process.env.MAGPIE_REMOTE_CARD_SETUP) return {};
  started = true;
  async function update() {
    try {
      const gateway = await gatewayInfo(directory);
      if (gateway.pid !== process.ppid) return;
      await mkdir(privateDir, { recursive: true });
      await withFileLock(join(privateDir, "read.lock"), async () => {
        const layout = await readJSON(stateFile).catch(e => { if (e.code !== "ENOENT") throw e; return null; });
        const previous = await readSnapshot().catch(() => null);
        // Multiple hosts, or a host started again, share the last refresh time.
        if (layout?.active && Date.now() - Date.parse(previous?.at) < 55_000) return;
        const configTime = (await stat(join(directory, "providers.json"))).mtimeMs;
        const full = !layout?.active || previous?.configTime !== configTime || !previous?.keysCheckedAt ||
          Date.now() - Date.parse(previous.keysCheckedAt) >= 600_000;
        let rows;
        try {
          rows = await remoteRows(gateway.url, full);
        } catch (error) {
          await publish({ ...snapshotOf([]), ...previous, warning: "本机网关暂时无法更新远端额度。" });
          throw error;
        }
        const report = await cardReport(directory, rows);
        const next = snapshotOf(report.rows);
        if (report.warning) next.warning = report.warning;
        next.configTime = configTime;
        next.keysCheckedAt = full ? next.at : previous?.keysCheckedAt;
        // The kept report omits gateway keys. The next full report also
        // notices a key removal and replaces this last known reading.
        if (!full && report.keepKeys && !next.groups.some(g => g.key)) {
          next.groups.push(...(previous?.groups || []).filter(g => g.key));
        }
        await publish(next);
        await reconcile(rows, layout?.active ? "follow" : "enable");
      });
    } catch (error) {
      console.error("[remotecard]", error.message);
    } finally {
      setTimeout(update, 60_000).unref();
    }
  }
  setTimeout(update, 250).unref();
  return {};
};
