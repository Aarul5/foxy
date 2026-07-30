import * as path from "path";
import type {
  ExecutorHostRequest,
} from "./executor-host-contracts";
import {
  handleExecutorHostRequest,
} from "./executor-host-operations";

let handled = false;

process.once("message", async (value: unknown) => {
  if (handled) return;
  handled = true;
  const backupRoot =
    process.env.FOXY_EXECUTOR_BACKUP_ROOT;
  const response = await handleExecutorHostRequest(
    value as ExecutorHostRequest,
    typeof backupRoot === "string" &&
      path.isAbsolute(backupRoot)
      ? backupRoot
      : "",
  );
  if (process.send) {
    process.send(response, () => {
      process.disconnect?.();
    });
  } else {
    process.exitCode = 1;
  }
});

setTimeout(() => {
  if (!handled) process.exit(1);
}, 10_000).unref();
