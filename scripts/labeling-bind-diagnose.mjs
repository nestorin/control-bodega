// Standalone diagnostic for the labeling integration harness.
//
// Answers one question: can this process open the TCP listeners that
// `pnpm run test:integration:labeling` needs?
//
//   node scripts/labeling-bind-diagnose.mjs
//
// It probes the App Check lab port (ephemeral by default) and every port the
// Firebase emulators bind. A denied `listen` is an infrastructure blockage:
// no change to the harness can work around it, because the emulators need the
// same capability.
//
// Exit code: 0 when every probe is allowed, 1 when at least one is denied.
import { EMULATOR_PORTS, probeLoopbackBind } from "./labeling-appcheck-lab.mjs";

const LAB_HOST = process.env.LABELING_INTEGRATION_LAB_HOST ?? "127.0.0.1";
const LAB_PORT = Number(process.env.LABELING_INTEGRATION_LAB_PORT ?? 0);

function describe(probe) {
  if (probe.ok) return `ALLOWED (${probe.message})`;
  if (probe.addressInUse) return `ALLOWED but busy (${probe.code} ${probe.message})`;
  return `DENIED (${probe.code} ${probe.syscall ?? "listen"}: ${probe.message})`;
}

async function main() {
  console.log(`[diagnose] host=${LAB_HOST} labPort=${LAB_PORT || "ephemeral"}`);
  console.log(`[diagnose] node=${process.version} platform=${process.platform} ${process.arch}`);

  const lab = await probeLoopbackBind({ host: LAB_HOST, port: LAB_PORT });
  console.log(`[diagnose] app-check lab ${LAB_HOST}:${LAB_PORT || "0"} -> ${describe(lab)}`);

  let denied = !lab.ok && !lab.addressInUse;
  for (const port of EMULATOR_PORTS) {
    const probe = await probeLoopbackBind({ host: LAB_HOST, port });
    console.log(`[diagnose] emulator port ${LAB_HOST}:${port} -> ${describe(probe)}`);
    if (!probe.ok && !probe.addressInUse) denied = true;
  }

  if (denied) {
    console.error(
      [
        "",
        "[diagnose] RESULT: BLOCKED — this environment denies TCP bind().",
        "[diagnose] The App Check lab and the Firebase emulators need the same capability,",
        "[diagnose] so `pnpm run test:integration:labeling` cannot start here.",
        "[diagnose] Fix: run outside the restricting sandbox (or grant network-bind permission).",
        "",
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

  console.log("[diagnose] RESULT: OK — every required listener can be opened.");
}

await main();
