#!/usr/bin/env node
// Diagnostic and manual reconciliation CLI for magpie-agent-tianshu-harness.
// Usage: magpie-tianshu [status | sync | restore [--disconnect] | doctor [--json] [--no-network]]

import { inspectBridge, pathsFor, restoreBridge, syncBridge } from "./bridge.mjs";
import { formatDoctorReport, runDoctor } from "./doctor.mjs";

const args = process.argv.slice(2);
const command = args[0] || "status";
const flags = args.slice(1);
const paths = pathsFor();

const USAGE = "Usage: magpie-tianshu [status | sync | restore [--disconnect] | doctor [--json] [--no-network]]";

function assertAllowedFlags(allowed) {
  const unknown = flags.filter((f) => !allowed.has(f));
  if (unknown.length > 0) {
    console.error(`Unknown option(s) for ${command}: ${unknown.join(", ")}\n${USAGE}`);
    process.exitCode = 1;
    return false;
  }
  return true;
}

try {
  if (command === "status") {
    if (assertAllowedFlags(new Set())) {
      const info = inspectBridge(paths);
      console.log(JSON.stringify(info, null, 2));
      if (info.controlError) process.exitCode = 1;
    }
  } else if (command === "sync") {
    if (assertAllowedFlags(new Set())) {
      const result = syncBridge(paths);
      console.log(JSON.stringify(result, null, 2));
      if (result.state === "partial_error") process.exitCode = 1;
    }
  } else if (command === "restore") {
    if (assertAllowedFlags(new Set(["--disconnect"]))) {
      const disconnect = flags.includes("--disconnect");
      const result = restoreBridge(paths, {}, { disconnect });
      console.log(JSON.stringify(result, null, 2));
      if (!disconnect && result.controlStillConnected) {
        console.error(
          "Note: Magpie connection.json is still active; if Magpie is running it will re-sync within ~1s. Run `magpie tianshu default` or `magpie-tianshu restore --disconnect` to stay disconnected.",
        );
      }
      if (result.state === "partial_error") process.exitCode = 1;
    }
  } else if (command === "doctor") {
    if (assertAllowedFlags(new Set(["--json", "--no-network"]))) {
      const asJson = flags.includes("--json");
      const noNetwork = flags.includes("--no-network");
      const report = await runDoctor(paths, { network: !noNetwork });
      console.log(asJson ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
      if (!report.ok) process.exitCode = 1;
    }
  } else if (command === "-h" || command === "--help" || command === "help") {
    console.log(USAGE);
  } else {
    console.error(`Unknown command: ${command}\n${USAGE}`);
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err?.message ?? String(err));
  process.exitCode = 1;
}
