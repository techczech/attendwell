import Foundation
import XCTest
import WorkshopCheckInCore

final class SwiftRecoveryHandoverTests: XCTestCase {
    func testExportGeneratedHostCheckIn() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let fixturePath = environment["ATTENDWELL_RECOVERY_FIXTURE"],
              let deviceId = environment["ATTENDWELL_RECOVERY_DEVICE"] else {
            throw XCTSkip("Run tests/swift-recovery-handover.test.ts to generate the host roster.")
        }
        let fixture = URL(fileURLWithPath: fixturePath, isDirectory: true)
        let rosterData = try Data(contentsOf: fixture.appendingPathComponent("roster.json"))
        let roster = try DeviceProtocol.decode(RosterSnapshot.self, from: rosterData)
        let person = try XCTUnwrap(roster.people.first { $0.displayName == "Alex Example" })
        let store = try CheckInStore(fileURL: fixture.appendingPathComponent("device.sqlite"),
                                     clock: FakeClock(wall: roster.serverTime))
        try store.setPairing(eventId: roster.eventId, participantAddress: "http://127.0.0.1:4318")
        XCTAssertTrue(try store.applyRoster(roster))

        let opId = try XCTUnwrap(savedOpId(try store.recordCheckIn(eventId: roster.eventId, personToken: person.personToken)))
        let exported = try store.exportRecovery(eventId: roster.eventId, deviceId: deviceId)
        XCTAssertEqual(exported.operationCount, 1)
        XCTAssertTrue(DeviceProtocol.privacyViolations(in: exported.data).isEmpty)

        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: exported.data) as? [String: Any])
        XCTAssertEqual(Set(json.keys), ["format", "version", "eventId", "eventCode", "deviceId", "exportedAt", "operations"])
        let operations = try XCTUnwrap(json["operations"] as? [[String: Any]])
        XCTAssertEqual(operations.count, 1)
        XCTAssertEqual(Set(try XCTUnwrap(operations.first).keys),
                       ["opId", "personToken", "displayName", "baseRevision", "windowRevisionSeen", "recordedAt"])
        let file = try DeviceProtocol.decode(RecoveryFile.self, from: exported.data)
        let operation = try XCTUnwrap(file.operations.first)
        XCTAssertEqual(file.eventId, roster.eventId)
        XCTAssertEqual(file.deviceId, deviceId)
        XCTAssertEqual(operation.opId, opId.uuidString.lowercased())
        XCTAssertEqual(operation.personToken, person.personToken)
        XCTAssertEqual(operation.baseRevision, person.revision)
        XCTAssertEqual(operation.windowRevisionSeen, roster.window.revision)

        let recoveryFile = fixture.appendingPathComponent("swift.attendance-recovery.json")
        try exported.data.write(to: recoveryFile, options: .atomic)
        XCTAssertEqual(try Data(contentsOf: recoveryFile), exported.data)
        try store.confirmRecoverySaved(exported.exportId)
        XCTAssertEqual(try store.outboxSummary(eventId: roster.eventId),
                       OutboxSummary(pending: 1, held: 0, acknowledged: 0))
        XCTAssertEqual(try store.status(eventId: roster.eventId, personToken: person.personToken), .savedOnThisIPad)
        XCTAssertEqual(try store.opId(eventId: roster.eventId, personToken: person.personToken), opId)
    }
}
