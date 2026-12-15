// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The two errors VmHost throws (types in engine/api/vm.ts).

import type { VmDeathReport } from "../api/vm.ts";

/** Every call on a dead instance throws this: once the browser's stack or
 * memory has run out inside the module, nothing in it can be trusted. */
export class VmDeadError extends Error {
  override readonly name = "VmDeadError";
  readonly report: VmDeathReport;
  constructor(report: VmDeathReport) {
    super(
      `the VM module died during ${report.call.operation}` +
        (report.state ? ` in state ${report.state.id} (${report.state.owner})` : "") +
        `: ${report.description}; load a new host`,
    );
    this.report = report;
  }
}

/** A re-entry past the depth limits (`VmLimits.reentryWeight` and
 * `reentryCap`). */
export class VmReentryRefusedError extends Error {
  override readonly name = "VmReentryRefused";
  constructor() {
    super("C stack overflow");
  }
}
