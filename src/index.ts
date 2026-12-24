import { sendErrorNotifications } from "./lib/notification.js";
import { loadCoreConfig } from "./lib/core-config.js";
import { runOrchestratorSupervisor, parseSupervisorArgs } from "./jobs/orchestrator-supervisor.js";
import { runOrchestratorStatus } from "./jobs/orchestrator-status.js";
import { runOrchestratorGate } from "./jobs/orchestrator-gate.js";
import { runContainerSweep, parseContainerSweepArgs } from "./jobs/container-sweep.js";
import { runWorktreeSweep, parseWorktreeSweepArgs } from "./jobs/worktree-sweep.js";
import { runDashboard } from "./jobs/dashboard.js";
import { writeRunMarker } from "./lib/run-log.js";

/**
 * The core's own entry point, so it runs without a host repository.
 *
 * A repository that embeds the core has a dispatcher of its own and lists these
 * alongside its own jobs; this one exists so the core is usable, and testable,
 * on its own terms.
 */

export type CoreJobName =
  | "orchestrator-supervisor"
  | "orchestrator-status"
  | "orchestrator-gate"
  | "container-sweep"
  | "worktree-sweep"
  | "dashboard";

// The orchestrator itself is deliberately absent: it is a resident session,
// not a job. Only its supervisor and its status view are cron-shaped.
const JOBS: Record<CoreJobName, () => Promise<void>> = {
  "orchestrator-supervisor": () =>
    runOrchestratorSupervisor(parseSupervisorArgs(process.argv.slice(3))),
  "orchestrator-status": runOrchestratorStatus,
  "orchestrator-gate": runOrchestratorGate,
  "container-sweep": () => runContainerSweep(parseContainerSweepArgs(process.argv.slice(3))),
  "worktree-sweep": () => runWorktreeSweep(parseWorktreeSweepArgs(process.argv.slice(3))),
  dashboard: runDashboard,
};

function isValidJobName(name: string): name is CoreJobName {
  return name in JOBS;
}

function printUsage(): void {
  console.error(`Usage: tsx src/index.ts <job-name>

Available jobs:
  orchestrator-supervisor  常駐オーケストレータの健全性確認と起動 (--restart で指示ファイル反映のため強制再起動)
  orchestrator-status      オーケストレータ・子エージェント・待ち案件の状態表示
  orchestrator-gate        待機明けに巡回が要るかを判定する (常駐セッションが待機の最後に呼ぶ)
  container-sweep          PRが完了した worktree の検証用コンテナを停止する
                           (--dry-run で判定だけ / --grace-hours=N / --report-after-days=N)
  worktree-sweep           PRが完了して60日を過ぎた worktree を消す。ブランチは残す
                           (--dry-run で対象・件数・空く容量の見込みだけ / --days=N で日数を変更)
  dashboard                状態をローカルの Web ダッシュボードで表示する (常駐。読み取り専用)`);
}

export async function main(): Promise<void> {
  const jobName = process.argv[2];

  if (!jobName || !isValidJobName(jobName)) {
    printUsage();
    process.exit(1);
  }

  writeRunMarker(jobName);

  try {
    await JOBS[jobName]();
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    console.error(`ジョブ実行エラー [${jobName}]:`, err.message);

    // ジョブが自分で通知済みなら二重に送らない
    const alreadyNotified =
      typeof error === "object" && error !== null && (error as { notified?: boolean }).notified === true;
    if (!alreadyNotified) {
      try {
        await sendErrorNotifications(loadCoreConfig(), jobName, err);
      } catch {
        // 設定の読み込み自体が失敗することもある。stderr には既に出ている
      }
    }

    process.exit(1);
  }
}

/* istanbul ignore next -- auto-invocation guard for testing */
if (process.env["VITEST"] === undefined) {
  main();
}
