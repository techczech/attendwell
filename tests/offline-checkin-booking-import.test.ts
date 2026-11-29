// Review reproduction (docs/reviews/2026-11-29-offline-check-in-meets-newer-booking-import.md): a check-in saved on a paired
// iPad while offline, delivered after a newer booking export changed the register. Each test records what the register stores,
// what the iPad is told and shows, and what the organiser's window shows, for normal upload, repeat delivery and the
// recovery-file preview. Fictional people only. The assertions cover the display corrections and preserve the booking and upload outcomes.
import {test,expect} from 'bun:test';
import {deviceRegistry} from '../server/device-attendance';
import {rowsOf,buildRegister,registerCsv} from '../desktop/shared/register-model';
import {recoveryReason} from '../desktop/shared/names-model';
import {setup} from './device-helpers';
import {fixture} from './fixtures-attendance';

type S=ReturnType<typeof setup>;
// A newer booking export added through the desktop app's name-list route (PR 5): preview, then write with the preview's key.
function newerExport(s:S,rows:{name:string;email:string;status:string}[]){
 const body={source:{kind:'paste' as const},rows:rows.map((r,i)=>({row:i+1,...r})),updateBookings:true};
 const preview=s.store.addNames(body,'test',{dryRun:true});
 return {preview:preview.plan,result:s.store.addNames({...body,planKey:preview.plan.planKey},'test')};
}
const CANCELLED_REASON='The booking is cancelled or not admitted from the waiting list.';
const CHANGED_REASON='This record changed after the iPad saved this check-in (an organiser change or a newer booking list).';
const registerQuery={filter:'all',sort:'name',query:'',readOnly:false} as const;
const registerRow=(s:S,id:string)=>rowsOf(s.store.list()).filter(r=>r.id===id);
const recoveryFile=(s:S,deviceId:string,operations:unknown[])=>{const e=deviceRegistry(s.store).event();return {format:'attendance-recovery',version:1,eventId:e.eventId,eventCode:e.eventCode,deviceId,exportedAt:new Date(s.clock.t).toISOString(),operations};};

test('cancellation from a newer export: the queued check-in is held, never applied; the iPad says "with the organiser", then drops the name',async()=>{
 const s=setup();const {credential}=await s.pairDevice();
 const bea=(await s.roster(credential)).people.find((p:any)=>p.displayName==='Bea Example');
 const op=s.op(bea.personToken,bea.revision);
 // Bea is checked in on the iPad offline; a newer export, added with "Update booking status", cancels her booking.
 const {preview}=newerExport(s,[{name:'Bea Example',email:'bea@example.org',status:'Cancelled'}]);
 expect(preview.rows[0]).toMatchObject({result:'updated',from:'confirmed',booking:'cancelled'});
 expect(s.store.db.query("SELECT active,booking,present FROM people WHERE id='b'").get()).toEqual({active:1,booking:'cancelled',present:0});
 // Normal upload and a repeat delivery (lost reply): held both times with the same answer; one operation row.
 expect((await s.send(credential,op)).body.results).toEqual([{opId:op.opId,outcome:'held',reason:'not_on_form'}]);
 expect((await s.send(credential,op)).body.results).toEqual([{opId:op.opId,outcome:'held',reason:'not_on_form'}]);
 expect(s.store.db.query('SELECT outcome,reason FROM operations WHERE opId=?').all(op.opId)).toEqual([{outcome:'conflict',reason:'not-eligible'}]);
 // The iPad's next roster has no Bea (cancelled is not eligible), so her held row leaves the list; only the held count remains.
 expect((await s.roster(credential)).people.some((p:any)=>p.displayName==='Bea Example')).toBe(false);
 // The register retains the held row for dismissal and still refuses an attempted check-in.
 expect(registerRow(s,'b')).toMatchObject([{status:'held',heldReason:CANCELLED_REASON,canCheckIn:false,inRoster:true}]);
 expect(buildRegister(s.store.list(),registerQuery).headline).toBe('0 of 4 here');
 expect((await s.org('POST','/api/resolve-conflict',{id:'b',action:'check-in'})).status).toBe(400);
 s.store.close();
});

test('cancellation, recovery-file preview: the preview and register give the same reason for a held check-in',async()=>{
 const s=setup();const {credential,deviceId}=await s.pairDevice();
 const bea=(await s.roster(credential)).people.find((p:any)=>p.displayName==='Bea Example');
 const op={...s.op(bea.personToken,bea.revision),displayName:'Bea Example'};
 newerExport(s,[{name:'Bea Example',email:'bea@example.org',status:'Cancelled'}]);
 const reg=deviceRegistry(s.store);
 const previewed=reg.importRecovery(recoveryFile(s,deviceId,[op]),'test',{dryRun:true});
 expect(previewed.rows).toEqual([{opId:op.opId,name:'Bea Example',outcome:'review',reason:'not_on_form',registerReason:'not-eligible'}]);
 // Preview writes nothing.
 expect(s.store.db.query('SELECT COUNT(*) AS n FROM operations').get()).toEqual({n:0});
 const imported=reg.importRecovery(recoveryFile(s,deviceId,[op]),'test');
 expect(imported.counts).toMatchObject({recorded:0,review:1});
 expect(registerRow(s,'b')[0]!.heldReason).toBe(CANCELLED_REASON);
 expect(recoveryReason(previewed.rows[0]!)).toBe(registerRow(s,'b')[0]!.heldReason!);
 // Importing the file again records nothing new.
 expect(reg.importRecovery(recoveryFile(s,deviceId,[op]),'test').rows[0]).toMatchObject({outcome:'review',reason:'not_on_form',registerReason:'not-eligible'});
 s.store.close();
});

test('absent cancelled people remain visible but are not expected and cannot be checked in',async()=>{
 const s=setup();
 expect(buildRegister(s.store.list(),registerQuery).headline).toBe('0 of 5 here');
 newerExport(s,[{name:'Bea Example',email:'bea@example.org',status:'Cancelled'}]);
 const roster=s.store.list();
 const view=buildRegister(roster,registerQuery);
 expect(view.rows.filter(r=>r.id==='b'||r.id==='c').map(r=>({id:r.id,status:r.status,canCheckIn:r.canCheckIn}))).toEqual([{id:'b',status:'cancelled',canCheckIn:false},{id:'c',status:'cancelled',canCheckIn:false}]);
 expect(view.headline).toBe('0 of 4 here');
 const notYet=buildRegister(roster,{...registerQuery,filter:'not-yet'});
 expect(notYet.rows.map(r=>r.id).sort()).toEqual(['a','d','m','w']);
 expect(view.counts.notYet).toBe(4);
 expect(registerCsv(roster)).toContain('Bea Example,bea@example.org,Cancelled,');
 const b=s.store.list().participants.find(p=>p.id==='b')!;
 expect((await s.org('POST','/api/attendance',{id:'b',present:true,version:b.version})).status).toBe(400);
 s.store.close();
});

test('revoked waiting-list admission (waiting list to booked): both organiser views explain that a newer booking list can cause the hold',async()=>{
 const s=setup();const {credential,deviceId}=await s.pairDevice();
 const w0=s.store.list().participants.find(p=>p.id==='w')!;
 s.store.admit('w',true,w0.version,'test');
 const wait=(await s.roster(credential)).people.find((p:any)=>p.displayName==='Waiting Example');
 const op=s.op(wait.personToken,wait.revision);
 // The newer export gives the admitted person a booked place: admission is revoked, the booking is now confirmed (still eligible).
 newerExport(s,[{name:'Waiting Example',email:'wait@example.org',status:'Confirmed'}]);
 expect(s.store.db.query("SELECT booking,admitted,present FROM people WHERE id='w'").get()).toEqual({booking:'confirmed',admitted:0,present:0});
 expect((await s.send(credential,op)).body.results).toEqual([{opId:op.opId,outcome:'held',reason:'stale'}]);
 expect((await s.send(credential,op)).body.results).toEqual([{opId:op.opId,outcome:'held',reason:'stale'}]);
 expect(registerRow(s,'w')).toMatchObject([{status:'held',heldReason:CHANGED_REASON,canCheckIn:true}]);
 const recovered=deviceRegistry(s.store).importRecovery(recoveryFile(s,deviceId,[{...op,displayName:'Waiting Example'}]),'test',{dryRun:true});
 expect(recovered.rows[0]).toMatchObject({outcome:'review',reason:'stale',registerReason:'changed'});
 expect(recoveryReason(recovered.rows[0]!)).toBe(CHANGED_REASON);
 // Nothing is lost: the organiser can check her in from the held row, and the iPad then shows her checked in.
 expect((await s.org('POST','/api/resolve-conflict',{id:'w',action:'check-in'})).status).toBe(200);
 expect((await s.roster(credential)).people.find((p:any)=>p.displayName==='Waiting Example').checkedIn).toBe(true);
 s.store.close();
});

test('revoked waiting-list admission (waiting list to cancelled): held as not eligible, like any cancellation',async()=>{
 const s=setup();const {credential}=await s.pairDevice();
 const w0=s.store.list().participants.find(p=>p.id==='w')!;
 s.store.admit('w',true,w0.version,'test');
 const wait=(await s.roster(credential)).people.find((p:any)=>p.displayName==='Waiting Example');
 const op=s.op(wait.personToken,wait.revision);
 newerExport(s,[{name:'Waiting Example',email:'wait@example.org',status:'Cancelled'}]);
 expect((await s.send(credential,op)).body.results).toEqual([{opId:op.opId,outcome:'held',reason:'not_on_form'}]);
 expect(s.store.db.query('SELECT reason FROM operations WHERE opId=?').get(op.opId)).toEqual({reason:'not-eligible'});
 s.store.close();
});

test('harmless newer export (same statuses, one new person): the queued check-in applies on upload and replay, and in a recovery preview',async()=>{
 const s=setup();const {credential,deviceId}=await s.pairDevice();
 const alex=(await s.roster(credential)).people.find((p:any)=>p.displayName==='Alex Example');
 const bea=(await s.roster(credential)).people.find((p:any)=>p.displayName==='Bea Example');
 const op=s.op(alex.personToken,alex.revision);
 const {preview}=newerExport(s,[{name:'Bea Example',email:'bea@example.org',status:'Confirmed'},{name:'Nia Newcomer',email:'nia@example.org',status:'Confirmed'}]);
 expect(preview.counts).toMatchObject({added:1,known:1,updated:0});
 expect((await s.send(credential,op)).body.results).toEqual([{opId:op.opId,outcome:'applied'}]);
 expect((await s.send(credential,op)).body.results).toEqual([{opId:op.opId,outcome:'already_applied'}]);
 expect(registerRow(s,'a')).toMatchObject([{status:'here',present:true}]);
 // The same full export imported again changes no record either.
 s.store.import(fixture,'test');
 const recovered=deviceRegistry(s.store).importRecovery(recoveryFile(s,deviceId,[{...s.op(bea.personToken,bea.revision),displayName:'Bea Example'}]),'test',{dryRun:true});
 expect(recovered.rows[0]).toMatchObject({outcome:'recorded'});
 s.store.close();
});

test('full import after a name list: a person added from the list and checked in offline is held against the old record even though the new record is listed',async()=>{
 const s=setup();const {credential}=await s.pairDevice();
 newerExport(s,[{name:'Nia Newcomer',email:'nia@example.org',status:'Confirmed'}]);
 const nia=(await s.roster(credential)).people.find((p:any)=>p.displayName==='Nia Newcomer');
 const op=s.op(nia.personToken,nia.revision);
 // A later full JSON export now carries Nia under the booking system's own id.
 s.store.import({...fixture,participants:[...fixture.participants,{id:'n',name:'Nia Newcomer',email:'nia@example.org',booking:'confirmed',sourceStatus:'Confirmed'}]},'test');
 expect((await s.send(credential,op)).body.results).toEqual([{opId:op.opId,outcome:'held',reason:'not_on_form'}]);
 // Organiser: two rows for Nia. The held one cannot be checked in; the live one says "Not yet".
 const rows=rowsOf(s.store.list()).filter(r=>r.name==='Nia Newcomer').map(r=>({status:r.status,inRoster:r.inRoster,canCheckIn:r.canCheckIn,heldReason:r.heldReason}));
 expect(rows).toEqual([{status:'not-yet',inRoster:true,canCheckIn:true,heldReason:null},{status:'held',inRoster:false,canCheckIn:false,heldReason:'A later full import no longer holds this booking under the same record.'}]);
 // iPad: the refreshed roster lists Nia under a new token, not checked in; her saved check-in is attached to the old token.
 const after=(await s.roster(credential)).people.filter((p:any)=>p.displayName==='Nia Newcomer');
 expect(after.map((p:any)=>({same:p.personToken===nia.personToken,checkedIn:p.checkedIn}))).toEqual([{same:false,checkedIn:false}]);
 s.store.close();
});
