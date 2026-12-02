import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { organiserOrigin, setup } from "./device-helpers";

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

type SwiftRecovery = {
  eventId: string;
  operations: Array<{
    opId: string;
    personToken: string;
    displayName: string;
    baseRevision: number;
    windowRevisionSeen: number;
    recordedAt: string;
  }>;
};

async function importRecovery(host: ReturnType<typeof setup>, bytes: Uint8Array, dryRun: boolean) {
  // The organiser route expects an envelope. Insert the file's original bytes verbatim.
  const body = Uint8Array.from(Buffer.concat([
    Buffer.from(`{"dryRun":${dryRun},"file":`),
    bytes,
    Buffer.from("}"),
  ]));
  const response = await host.organiser(new Request(organiserOrigin + "/api/organiser/recovery-import", {
    method: "POST",
    headers: { Origin: organiserOrigin, "Content-Type": "application/json", "X-Attendance-Request": "1" },
    body,
  }));
  return { status: response.status, body: await response.json() };
}

function assertRecordedPreview(preview: Awaited<ReturnType<typeof importRecovery>>, opId: string) {
  const outcome = preview.body.rows?.[0]?.outcome;
  if (preview.status !== 200 || outcome !== "recorded") {
    throw new Error(`Organiser preview did not recognise the Swift operation (HTTP ${preview.status}, ${outcome ?? "no outcome"}).`);
  }
  expect(preview).toMatchObject({
    status: 200,
    body: {
      written: false,
      counts: { recorded: 1, already: 0, review: 0, refused: 0 },
      rows: [{ opId, name: "Alex Example", outcome: "recorded" }],
    },
  });
}

function registerState(db: Database) {
  return {
    checkIns: db.query("SELECT * FROM audit WHERE verb = 'check-in' ORDER BY id").all(),
    operations: db.query("SELECT * FROM operations ORDER BY opId").all(),
    present: db.query("SELECT id, name, version FROM people WHERE present = 1 ORDER BY id").all(),
    holds: db.query("SELECT * FROM device_holds ORDER BY id").all(),
  };
}

function databaseVersion(db: Database) {
  return db.query("PRAGMA data_version").get();
}

macTest("Swift recovery bytes preview, commit and replay against the original register", async () => {
  const root = await mkdtemp(join(tmpdir(), "attendwell-swift-recovery-"));
  const registerPath = join(root, "register.sqlite");
  const host = setup({ dbPath: registerPath });
  const readback = new Database(registerPath, { readonly: true });
  try {
    const { credential, deviceId } = await host.pairDevice({ label: "Fixture iPad" });
    const roster = await host.roster(credential);
    const bytes = await exportWithSwift(root, roster, deviceId);
    const exported = JSON.parse(bytes.toString("utf8")) as SwiftRecovery;
    expect(exported).toMatchObject({
      format: "attendance-recovery",
      version: 1,
      eventId: roster.eventId,
      eventCode: roster.eventCode,
      deviceId,
      operations: [{ displayName: "Alex Example" }],
    });
    console.info("Swift export: 1 XCTest passed, exact recovery file written, operation still pending.");
    const operation = exported.operations[0]!;
    const initial = registerState(readback);
    const initialVersion = databaseVersion(readback);

    assertRecordedPreview(await importRecovery(host, bytes, true), operation.opId);
    expect(registerState(readback)).toEqual(initial);
    expect(databaseVersion(readback)).toEqual(initialVersion);

    const misnamed = Buffer.from(bytes.toString("utf8").replace('"baseRevision"', '"base_revision"'));
    expect(misnamed).not.toEqual(bytes);
    const rejectedPreview = await importRecovery(host, misnamed, true);
    expect(rejectedPreview.body).toMatchObject({
      written: false,
      counts: { recorded: 0, already: 0, review: 0, refused: 1 },
      rows: [{ opId: operation.opId, outcome: "refused", reason: "invalid" }],
    });
    expect(() => assertRecordedPreview(rejectedPreview, operation.opId))
      .toThrow("Organiser preview did not recognise the Swift operation (HTTP 200, refused).");
    expect(registerState(readback)).toEqual(initial);
    expect(databaseVersion(readback)).toEqual(initialVersion);

    const wrongPath = join(root, "another-register.sqlite");
    const wrong = setup({ dbPath: wrongPath });
    const wrongReadback = new Database(wrongPath, { readonly: true });
    try {
      const otherDevice = await wrong.pairDevice();
      expect((await wrong.roster(otherDevice.credential)).eventId).not.toBe(exported.eventId);
      const wrongInitial = registerState(wrongReadback);
      const wrongVersion = databaseVersion(wrongReadback);
      for (const dryRun of [true, false]) {
        const refused = await importRecovery(wrong, bytes, dryRun);
        expect(refused.status).toBe(409);
        expect(refused.body.error).toContain("another workshop");
        expect(registerState(wrongReadback)).toEqual(wrongInitial);
        expect(databaseVersion(wrongReadback)).toEqual(wrongVersion);
      }
    } finally {
      wrongReadback.close();
      wrong.store.db.close();
    }

    expect(await importRecovery(host, bytes, false)).toMatchObject({
      status: 200,
      body: {
        written: true,
        counts: { recorded: 1, already: 0, review: 0, refused: 0 },
        rows: [{ opId: operation.opId, name: "Alex Example", outcome: "recorded" }],
      },
    });
    console.info("Organiser import: dry-run rolled back, misnamed field refused, other event refused, one commit.");
    const committed = registerState(readback);
    expect(committed).toMatchObject({
      checkIns: [{ participantId: "a", verb: "check-in", deviceId }],
      operations: [{ opId: operation.opId, participantId: "a", kind: "device-check-in", outcome: "applied", deviceId }],
      present: [{ id: "a", name: "Alex Example" }],
      holds: [],
    });
    expect(databaseVersion(readback)).not.toEqual(initialVersion);

    expect(await importRecovery(host, bytes, false)).toMatchObject({
      status: 200,
      body: {
        written: true,
        counts: { recorded: 0, already: 1, review: 0, refused: 0 },
        rows: [{ opId: operation.opId, outcome: "already" }],
      },
    });
    const { displayName: _displayName, ...liveOperation } = operation;
    const live = await host.send(credential, liveOperation);
    expect(live.status).toBe(200);
    expect(live.body.results).toEqual([{ opId: operation.opId, outcome: "already_applied" }]);
    expect(registerState(readback)).toEqual(committed);
    expect(await readFile(join(root, "swift.attendance-recovery.json"))).toEqual(bytes);
    console.info("SQLite readback: one check-in and operation, same opId on replay and live delivery.");
  } finally {
    readback.close();
    host.store.db.close();
    await rm(root, { recursive: true, force: true });
  }
}, 200_000);
