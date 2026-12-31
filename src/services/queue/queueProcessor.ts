import { createBackgroundChecker, type BackgroundChecker } from "../backgroundCheckers";
import { useUIStore } from "@/stores/uiStore";
import { useAccountStore } from "@/stores/accountStore";
import {
  getPendingOperations,
  updateOperationStatus,
  deleteOperation,
  incrementRetry,
  compactQueue,
  recoverInterruptedOperations,
} from "../db/pendingOperations";
import { executeQueuedAction } from "../emailActions";
import { classifyError, retriesSafely } from "@/utils/networkErrors";
import { surfaceUnsentMessages } from "@/voa/compose/unsentMessages";

const BATCH_SIZE = 50;

let checker: BackgroundChecker | null = null;

/** When this run started. Operations older than it and still `executing` were cut short by a quit. */
const startedAt = Math.floor(Date.now() / 1000);
let recovery: Promise<void> | null = null;

/** Once per run, before anything is executed. Tried again when it failed. */
function recover(): Promise<void> {
  recovery ??= recoverInterruptedOperations(startedAt).then(
    // A send the last run left unsure (or failed) is shown now, never sent again.
    showUnsent,
    (err) => {
      recovery = null;
      throw err;
    },
  );
  return recovery;
}

function showUnsent(): void {
  void surfaceUnsentMessages().catch((err) => console.error("[QueueProcessor] could not show unsent mail:", err));
}

/**
 * The pass each account has in flight. Its operations run in order; the other accounts' do not wait for them. A second
 * caller (the online event while the timer runs) waits for the pass and asks for one more.
 */
const passes = new Map<string, { done: Promise<void>; again: boolean }>();

async function processQueue(): Promise<void> {
  await recover();
  if (!useUIStore.getState().isOnline) return;
  const results = await Promise.allSettled(useAccountStore.getState().accounts.map((account) => processAccount(account.id)));
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

function processAccount(accountId: string): Promise<void> {
  const current = passes.get(accountId);
  if (current) {
    current.again = true;
    return current.done;
  }
  const pass = { done: Promise.resolve(), again: false };
  passes.set(accountId, pass);
  pass.done = (async () => {
    try {
      do {
        pass.again = false;
        await processOnce(accountId);
      } while (pass.again);
    } finally {
      passes.delete(accountId);
    }
  })();
  return pass.done;
}

async function processOnce(accountId: string): Promise<void> {
  // Compact first to eliminate redundant ops
  await compactQueue(accountId);

  const ops = await getPendingOperations(accountId, BATCH_SIZE);
  for (const op of ops) {
    try {
      // Mark as executing
      await updateOperationStatus(op.id, "executing");

      // Parse params and execute
      const params = JSON.parse(op.params) as Record<string, unknown>;
      await executeQueuedAction(op.account_id, op.operation_type, params);

      // Success: delete from queue
      await deleteOperation(op.id);
    } catch (err) {
      const classified = classifyError(err);

      if (retriesSafely(op.operation_type, classified)) {
        // Increment retry with exponential backoff
        await updateOperationStatus(op.id, "pending", classified.message);
        await incrementRetry(op.id);
      } else {
        // Refused for good (`failed`), or a send that may have gone (`uncertain`): neither runs again by itself.
        const uncertain = op.operation_type === "sendMessage" && classified.isRetryable;
        await updateOperationStatus(op.id, uncertain ? "uncertain" : "failed", classified.message);
      }
    }
  }

  // A send that failed here (refused, or of unknown outcome) is shown, never sent again.
  if (ops.some((op) => op.operation_type === "sendMessage")) showUnsent();
}

export function startQueueProcessor(): void {
  if (checker) return;
  checker = createBackgroundChecker("QueueProcessor", processQueue, 30_000);
  checker.start();
}

export function stopQueueProcessor(): void {
  checker?.stop();
  checker = null;
}

/**
 * Trigger an immediate queue flush (e.g., when coming back online).
 * Returns a promise that resolves when processing completes.
 */
export async function triggerQueueFlush(): Promise<void> {
  try {
    await processQueue();
  } catch (err) {
    console.error("[QueueProcessor] flush failed:", err);
  }
}
