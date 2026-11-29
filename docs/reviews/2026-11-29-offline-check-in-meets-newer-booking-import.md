---
title: An offline iPad check-in meets a newer booking import
type: review
status: current
date: 2026-11-29
base: fdf0fa7 (origin/main)
scope: server/store-attendance.ts, server/names-list.ts, server/device-attendance.ts, desktop/shared/register-model.ts, desktop/shared/names-model.ts, ipad/WorkshopCheckInCore (store and kiosk status)
reproduction: tests/offline-checkin-booking-import.test.ts
---
# An offline iPad check-in meets a newer booking import

## Finding

No attendance is lost or recorded wrongly in the register. On every path traced, a check-in saved on the iPad is either recorded once or held for the organiser, and a repeat delivery or a second import of the recovery file gives the same answer without writing twice.

What is shown is wrong in four places. The organiser's window counts cancelled people as expected and offers a check-in the register then refuses. Three held reasons describe the wrong cause. After a full import that follows a name list, one person appears twice on the laptop and as not checked in on the iPad. All four are display faults. None needs a change to booking or attendance policy, and the ticket at the end fixes three of them.

## What was traced

PR 5 added `updateBookings` to the name-list route (`AttendanceStore.addNames`, `planNames`). With it, a newer export changes the booking of people already in the register, matched by email. Each change runs `UPDATE people … version=version+1`, keeps `active=1` and clears `admitted` when the booking changes. The full import (`AttendanceStore.import`) already did this, and it also marks people missing from the file inactive.

The iPad saves a check-in with the record revision it last saw (`base_revision`). On upload, `DeviceRegistry.apply` sends it to `participantCheckIn`, which checks in this order:

1. The person is inactive: held, `not-in-roster` (in `apply`, before `participantCheckIn`).
2. The booking is not eligible (cancelled, or waiting list and not admitted): held, `not-eligible`.
3. Two eligible people share the name: held, `duplicate-name`.
4. Already present: `already`.
5. The revision differs from the one the iPad saw: held, `changed`.
6. Otherwise recorded.

The wire answer maps `changed` to `stale` and both `not-eligible` and `not-in-roster` to `not_on_form` (`HELD_REASON`). The iPad stores `held` as final, never retries it and shows the person as "With the organiser" ("Thank you. The organiser will confirm your check-in."). Its names list is rebuilt from each roster, which holds only eligible, active people (`participantNames`). A held person who is no longer eligible therefore leaves the iPad's list, and only the "Needs review on the laptop" count remains.

A repeat delivery finds the stored operation by `opId` and returns its first answer (`applied` comes back as `already_applied`). A recovery file goes through the same `apply`, without the window check. The preview runs the import in a transaction and rolls it back, so the preview is exactly what the import does. The organiser's window builds its rows from `list()` and `conflicts()` in `desktop/shared/register-model.ts`, and the recovery sheet's wording comes from `desktop/shared/names-model.ts`.

## Cases

All people are fictional (`tests/fixtures-attendance.ts`, plus "Nia Newcomer"). Each row is one test in `tests/offline-checkin-booking-import.test.ts`.

| Case | Register stores | iPad is told and shows | Organiser sees | Recovery preview |
|---|---|---|---|---|
| Newer export cancels Bea after her offline check-in | Not present; held `not-eligible` | `held` / `not_on_form`, the same on replay; "With the organiser"; Bea leaves the list at the next roster | Held: "This booking needs an organiser check." "Check in" is offered and refused (400); only Dismiss works | "Not on the name list any more." (**D1**) |
| Newer export cancels Bea, no queued check-in | Active, cancelled | Not listed | "Not yet", counted in "0 of 6 here", "Check in" offered and refused (**D2**) | — |
| Admitted waiting-list person given a booked place by the newer export | Not present; held `changed`; admission cleared, booking confirmed | `held` / `stale`, the same on replay | Held: "Changed by an organiser after the iPad saved this check-in." No organiser changed it (**D3**). "Check in" on the held row works | `review` / `stale`, with the same organiser wording |
| Admitted waiting-list person cancelled by the newer export | Held `not-eligible` | `held` / `not_on_form` | As for the first case | As for the first case (D1) |
| Harmless newer export: same statuses, one new person | Recorded once; no revision changes | `applied`, then `already_applied` | "Here" | `recorded` |
| Same full export imported again | No record changes | Applies | "Here" | `recorded` |
| Full import after a name list: Nia was added from a list, checked in offline, then the export carries her under its own id | Old list record inactive, held `not-in-roster`; new record not present | `held` / `not_on_form`; the next roster lists Nia under a new token, "not checked in" (**D4**) | Two rows for Nia: held "This booking is no longer in the name list." (cannot be checked in) and "Not yet" | "Not on the name list any more." |

## Discrepancies and the smallest test for each

**D1. The recovery preview and the register give different reasons for the same held check-in.** For a cancelled booking the preview says "Not on the name list any more.", while the register row for the same person says "This booking needs an organiser check." The person is on the list, with a cancelled booking. Cause: `importRecovery` builds its rows from the wire `Outcome`, whose `not_on_form` merges `not-eligible` and `not-in-roster`, and `RECOVERY_REASONS.not_on_form` then picks the removed-booking wording. The recovery report is an organiser route, so it can carry the register's own reason. Smallest test: the test "cancellation, recovery-file preview", asserting that `recoveryReason(preview row)` equals the register row's `heldReason`.

**D2. Cancelled people count as expected in the organiser's register.** `rowsOf` gives any person who is not present and not on the waiting list the status "Not yet" with `canCheckIn: true`, and `countsOf` counts them in the total. A cancelled booking is never eligible, so the register refuses the check-in with 400 ("Only a confirmed or admitted waiting-list booking can be checked in"). The comment on `RosterPerson.booking` says "cancelled people are not in the active roster", which is not true of `list()`: both the full import and the PR 5 route keep cancelled people active. This was already true for cancelled rows in a full import. PR 5 makes it routine, because every cancellation in a newer export now lands in an existing register. The same applies to a held row for a cancelled person: "Check in" is offered and refused. Smallest test: "cancelled people stay in the organiser register", asserting that a cancelled, absent person is not counted in the total, is not "Not yet" and has `canCheckIn: false`.

**D3. A booking change from an import is reported as an organiser's change.** When a newer export changes the booking of someone whose check-in is waiting on the iPad, the revision moves, and a booking that is still eligible (waiting list to booked) is held as `changed`. The register says "Changed by an organiser after the iPad saved this check-in.", and the recovery sheet says the same for `stale`. Nothing is lost, because "Check in" on the held row records it. Smallest test: "revoked waiting-list admission (waiting list to booked)", asserting wording that names both causes.

**D4. After a full import that follows a name list, one person shows twice and the iPad shows them as not checked in.** People added from a list have `list-` ids. A full import does not contain those ids, so it marks them inactive even when the export holds the same person under its own id (documented in `docs/reference-roster-import.md`). A check-in saved for the list record is held as `not-in-roster`. The organiser sees a held row saying "no longer in the name list" beside a "Not yet" row for the same name. The iPad's next roster lists the person under the new record, not checked in, so they may be asked to check in again. The second check-in would record on the new record, leaving the held row to dismiss. The same happens when the CoSy adapter's id changes because a name was corrected, since that id is derived from the email and the name. This sits on the full-import route rather than PR 5's, and matching a held check-in to another record is a policy question, so the ticket fixes only the wording. Smallest test: "full import after a name list", asserting a single row per person once the policy is settled.

Two smaller observations, not in the ticket:

- On the iPad, a person whose booking was cancelled after they checked in sees "Thank you. The organiser will confirm your check-in." Then they leave the names list at the next roster, so the iPad no longer shows their own status. Only the held count stays on the kiosk. This follows from the names-only, eligible-only roster.
- The window's email review (`reviewRecipients` in `register-model.ts`) includes a present person whose booking was later cancelled. The register's own `recipients()` excludes them, so the two email lists can differ by that person.

## Owner decisions

These touch attendance policy, which this review does not change:

1. When a newer export gives a booked place to someone whose check-in is waiting on the iPad (waiting list to booked), should the check-in be recorded automatically instead of held for review?
2. Someone checked in, and a later export cancels their booking. Should the register keep counting them as here, and should they get the follow-up email?
3. When a full import replaces a person added from a name list with the same email under a booking id, should a check-in held for the old record move to the new one?

## Ticket: show cancelled bookings and held reasons as the register stores them

**Goal.** The organiser's window and the recovery sheet describe held check-ins and cancelled bookings as the register stores them. Booking and attendance rules do not change.

**Changes.**

1. `desktop/shared/register-model.ts`
   - Add a `cancelled` row status, labelled "Cancelled", for a person with `booking === 'cancelled'` who is not present and not held.
   - Give such a person `canCheckIn: false`, and leave them out of `total` and `notYet` in `countsOf`.
   - Give a held row whose person is cancelled, or on the waiting list and not admitted, `canCheckIn: false`, so only Dismiss is offered.
   - Leave a present cancelled person as now (see owner decision 2).
   - Correct the comment on `RosterPerson.booking`.
   - Update `registerCsv` so the Status column uses the new label.
2. `HELD_TEXT` in the same file:
   - `changed`: "This record changed after the iPad saved this check-in (an organiser change or a newer booking list)."
   - `not-eligible`: "The booking is cancelled or not admitted from the waiting list."
   - `not-in-roster`: "A later full import no longer holds this booking under the same record."
3. `server/device-attendance.ts`
   - Add `registerReason` (the store's own reason: `changed`, `not-eligible`, `duplicate-name`, `not-in-roster`) to each `review` `RecoveryRow`.
   - Leave the wire `Outcome` and `HELD_REASON` unchanged.
4. `desktop/shared/names-model.ts`
   - Have `recoveryReason` use `heldText(row.registerReason)` when the field is present, and fall back to the current table.
   - Add the optional field to the `RecoveryRow` type in `server/device-attendance.ts`; `names-model.ts` imports that type.
5. `tests/offline-checkin-booking-import.test.ts`
   - Change the assertions marked as discrepancies: D1 preview reason equals register reason; D2 cancelled row status, count and `canCheckIn`; D3 the new `changed` wording.
   - Leave the D4 assertions until owner decision 3 is made.
   - Run the existing `desktop/tests` model tests and update them where they assert the old wording or counts.

**Accept when.**

- `bun test tests/offline-checkin-booking-import.test.ts tests/recovery-import.test.ts tests/device-review.test.ts desktop/tests/register-model.test.ts desktop/tests/names-model.test.ts` passes.
- `bun run check` is clean.
- The headline for the fixture with one cancelled booking reads "0 of 5 here".

**Out of scope.**

- Any change to `participantCheckIn`, `import`, `addNames`, the eligibility rule or the wire protocol.
- The iPad app.
- The nearby-sync spike.
- Packaging.
- Real iPads or workshop records.
