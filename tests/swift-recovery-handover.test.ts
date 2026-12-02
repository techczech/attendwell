import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setup } from "./device-helpers";

const swiftPackage = resolve(import.meta.dir, "../ipad/WorkshopCheckInCore");
const macTest = test.skipIf(process.platform !== "darwin");

async function exportWithSwift(root: string, roster: unknown, deviceId: string) {
  await writeFile(join(root, "roster.json"), JSON.stringify(roster));
  const swift = Bun.spawn([
    "/usr/bin/swift", "test", "--package-path", swiftPackage, "--scratch-path", join(root, "swift-build"),
    "--jobs", "2", "--filter", "SwiftRecoveryHandoverTests/testExportGeneratedHostCheckIn",
  ], {
    env: {
      HOME: root,
      TMPDIR: root,
      PATH: "/usr/bin:/bin",
      ATTENDWELL_RECOVERY_FIXTURE: root,
      ATTENDWELL_RECOVERY_DEVICE: deviceId,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 180_000,
  });
  const [code, stdout, stderr] = await Promise.all([
    swift.exited, new Response(swift.stdout).text(), new Response(swift.stderr).text(),
  ]);
  if (code !== 0 || !stdout.match(/Executed 1 tests?, with 0 failures/u)) {
    throw new Error(`Swift export phase failed (exit ${code}):\n${stdout}\n${stderr}`);
  }
  return readFile(join(root, "swift.attendance-recovery.json"));
}

macTest("Swift exports the generated host check-in and keeps the operation pending", async () => {
  const root = await mkdtemp(join(tmpdir(), "attendwell-swift-recovery-"));
  const host = setup({ dbPath: join(root, "register.sqlite") });
  try {
    const { credential, deviceId } = await host.pairDevice({ label: "Fixture iPad" });
    const roster = await host.roster(credential);
    const bytes = await exportWithSwift(root, roster, deviceId);
    expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({
      format: "attendance-recovery",
      version: 1,
      eventId: roster.eventId,
      eventCode: roster.eventCode,
      deviceId,
      operations: [{ displayName: "Alex Example" }],
    });
    console.info("Swift export: 1 XCTest passed, exact recovery file written, operation still pending.");
  } finally {
    host.store.db.close();
    await rm(root, { recursive: true, force: true });
  }
}, 200_000);
