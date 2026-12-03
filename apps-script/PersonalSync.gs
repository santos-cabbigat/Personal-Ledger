// Event-driven journal mirror. Historical Ledger Archive rows are never changed.
function personalSyncRpc_(action,p){
  const proof=PropertiesService.getScriptProperties().getProperty('PERSONAL_ARCHIVE_PROOF');
  if(!proof)throw Error('Archive connection is not configured.');
  const response=UrlFetchApp.fetch(PERSONAL_DB_URL_+'/rest/v1/rpc/personal_ledger_sync',{
    method:'post',headers:{apikey:PERSONAL_PUBLIC_KEY_},contentType:'application/json',
    payload:JSON.stringify({action,proof,p:p||{}}),muteHttpExceptions:true});
  const body=JSON.parse(response.getContentText());
  if(response.getResponseCode()>=300)throw Error(body.message||'Sync request failed.');
  return body;
}
function personalSyncOwner_(){
  const sheet=SpreadsheetApp.openById(ledgerId_());
  if(sheet.getOwner().getEmail().toLowerCase()!==Session.getEffectiveUser().getEmail().toLowerCase())
    throw Error('Run this as the workbook owner.');
  return sheet;
}
function syncHash_(record){
  const canonical=JSON.stringify(record);
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,canonical)
    .map(v=>(v&255).toString(16).padStart(2,'0')).join('');
}
function syncAccountMap_(sheet,book){
  const rows=sheet.getSheetByName('Accounts').getDataRange().getValues().slice(1);
  const map=new Map();
  for(const row of rows){if(row[0] && row[4]==='Posting' && row[5]===book)
    map.set(String(row[0]),{code:String(row[0]),value:row[0],name:String(row[1]),type:String(row[2])});}
  return map;
}
function syncMissingAccounts_(sheet){
  const tab=sheet.getSheetByName('Accounts'),snapshot=personalSyncRpc_('snapshot');
  const existing=accounts_(sheet);
  for(const a of snapshot.accounts){
    const matches=existing.filter(x=>x.book===a.book && x.use===a.use &&
      (x.code===a.code || (x.name===a.name && x.type===a.type)));
    if(matches.length>1 || (matches.length===1 && matches[0].code===a.code &&
        (matches[0].type!==a.type || matches[0].name!==a.name)))
      throw Error('Review account '+a.book+' · '+a.code+' before syncing.');
    if(matches.length===0){
      const row=[a.code,a.name,a.type,a.parent,a.use,a.book,a.role];
      tab.getRange(tab.getLastRow()+1,1,1,7).setValues([row]);
      existing.push({...a});
    }
  }
}
function syncCode_(chart,line){
  const exact=chart.get(String(line.code));
  if(exact && exact.name===line.name && exact.type===line.type)return exact.value;
  const matches=[...chart.values()].filter(a=>a.name===line.name && a.type===line.type);
  if(matches.length!==1)throw Error('Map the posting account '+line.name+' in the Sheet first.');
  return matches[0].value;
}
function syncPosting_(rows){
  return JSON.stringify(rows.map(row=>[String(row[3]),Number(row[7]||0),Number(row[8]||0)]).sort((a,b)=>a[0].localeCompare(b[0])));
}
function syncPostedStatus_(tab,positions,entry,rows){
  if(entry.draft || !entry.poster)return false;
  let changed=false;
  positions.forEach((pos,index)=>{
    if(!rows[index][9]){tab.getRange(pos,10).setValue(entry.poster);changed=true;}
    if(!rows[index][11]){tab.getRange(pos,12).setValue(entry.key);changed=true;}
  });
  return changed;
}
function syncRows_(sheet,entry){
  const chart=syncAccountMap_(sheet,entry.book);
  return entry.lines.map(line=>[entry.id,new Date(entry.day+'T12:00:00Z'),line.reference||'',syncCode_(chart,line),line.name,line.type,
    line.lineMemo||entry.memo,Number(line.debit)||'',Number(line.credit)||'',
    entry.draft?'':entry.poster,entry.draft?'':new Date(),entry.draft?'':entry.key,
    line.project||'', '',line.category||'']);
}
function syncJournal_(sheet,event){
  const entry=event.payload,tab=sheet.getSheetByName(entry.book);
  if(!tab)throw Error('Missing journal tab '+entry.book);
  const last=tab.getLastRow(),ids=last>1?tab.getRange(2,1,last-1,1).getDisplayValues().map(r=>r[0]):[];
  const positions=ids.flatMap((id,i)=>id===entry.id?[i+2]:[]);
  const marker=entry.key+'|'+entry.revision;
  const props=PropertiesService.getScriptProperties();
  const current=positions.map(pos=>tab.getRange(pos,1,1,15).getValues()[0]);
  const stored=positions.map(pos=>String(tab.getRange(pos,19).getValue()||''));
  const expected=event.operation==='delete'?[]:syncRows_(sheet,entry);
  if(positions.length){
    if(stored.every(x=>x===marker) && syncPosting_(current)===syncPosting_(expected)){
      if(syncPostedStatus_(tab,positions,entry,current))
        props.setProperty('SYNC_'+entry.key,syncHash_(positions.map(pos=>tab.getRange(pos,1,1,15).getValues()[0])));
      return;
    }
    const previous=props.getProperty('SYNC_'+entry.key);
    const staged=props.getProperty('SYNC_INFLIGHT_'+entry.key)===marker;
    if(previous && previous!==syncHash_(current) && !staged)throw Error('Sheet entry '+entry.id+' changed. Review before replacing.');
    if(!previous && event.operation!=='delete' && syncPosting_(current)!==syncPosting_(expected))
      throw Error('Existing Sheet entry '+entry.id+' differs. Review both versions.');
    if(!previous && event.operation==='delete')throw Error('Untracked Sheet entry '+entry.id+' cannot be deleted automatically.');
    if(event.operation!=='delete' && stored.every(x=>!x) && syncPosting_(current)===syncPosting_(expected)){
      syncPostedStatus_(tab,positions,entry,current);
      for(const pos of positions)tab.getRange(pos,19).setValue(marker);
      props.setProperty('SYNC_'+entry.key,syncHash_(positions.map(pos=>tab.getRange(pos,1,1,15).getValues()[0])));
      return; // Link the existing journal without changing its receipt or posted timestamp.
    }
    props.setProperty('SYNC_INFLIGHT_'+entry.key,marker);
    for(const pos of positions){
      tab.getRange(pos,1,1,15).clearContent();
      tab.getRange(pos,19).clearContent();
    }
  }
  if(event.operation==='delete'){
    props.deleteProperty('SYNC_'+entry.key);
    props.deleteProperty('SYNC_INFLIGHT_'+entry.key);
    return;
  }
  props.setProperty('SYNC_INFLIGHT_'+entry.key,marker);
  // Report formulas can fill column R far below the visible journal. Append
  // after the last journal cell in A:O, not after the last formula row.
  const occupied=last>1?tab.getRange(2,1,last-1,15).getValues():[];
  const start=occupied.reduce((row,cells,i)=>cells.some(value=>value!==''&&value!==null)?i+2:row,1)+1;
  if(tab.getMaxRows()<start+expected.length-1)tab.insertRowsAfter(tab.getMaxRows(),start+expected.length-1-tab.getMaxRows());
  // Strict account pickers can reject programmatic writes when their list
  // contains both text and numeric codes. Keep validation for manual edits.
  const codeCells=tab.getRange(start,4,expected.length,1),rules=codeCells.getDataValidations();
  codeCells.clearDataValidations();
  try{tab.getRange(start,1,expected.length,15).setValues(expected);}
  finally{codeCells.setDataValidations(rules);}
  tab.getRange(start,19,expected.length,1).setValues(expected.map(()=>[marker]));
  SpreadsheetApp.flush();
  if(syncPosting_(tab.getRange(start,1,expected.length,15).getValues())!==syncPosting_(expected))
    throw Error('Journal readback differs; event remains for retry.');
  props.setProperty('SYNC_'+entry.key,syncHash_(tab.getRange(start,1,expected.length,15).getValues()));
  props.deleteProperty('SYNC_INFLIGHT_'+entry.key);
}
function processPersonalSync(){
  const sheet=personalSyncOwner_(),lock=LockService.getScriptLock();
  if(!lock.tryLock(1000))return;
  let processed=0;
  try{
    syncMissingAccounts_(sheet);
    for(let round=0;round<10;round++){
      const batch=personalSyncRpc_('batch');let failed=false;
      for(const event of batch){
        try{
          if(event.stale){} // Superseded by a later revision of the same entry.
          else if(event.operation==='catalog')syncMissingAccounts_(sheet);
          else syncJournal_(sheet,event);
          personalSyncRpc_('ack',{seq:event.seq,revision:event.revision,operation:event.operation,key:event.entry_key});
          processed++;
        }catch(error){
          failed=true;
          personalSyncRpc_('fail',{seq:event.seq,revision:event.revision,error:String(error.message||error)});
          console.error('Sync '+event.seq+': '+error);
        }
      }
      if(failed || batch.length<20)break;
    }
  }finally{lock.releaseLock();}
  if(processed)dailyPersonalArchive();
}
function doPost(e){
  const secret=PropertiesService.getScriptProperties().getProperty('PERSONAL_SYNC_SECRET');
  const request=JSON.parse(e?.postData?.contents||'{}');
  if(!secret || request.secret!==secret)return ContentService.createTextOutput('Unauthorized');
  if(request.retry)retryPersonalSync();else processPersonalSync();
  return ContentService.createTextOutput('Received');
}
function retryPersonalSync(){
  const sheet=personalSyncOwner_(),actor=sheet.getOwner().getEmail().toLowerCase();
  for(const book of bookNames_(sheet))syncSheetBook_(sheet,book,actor);
  processPersonalSync();
}

function syncSheetEntries_(sheet,book){
  const tab=sheet.getSheetByName(book),chart=syncAccountMap_(sheet,book),tz=sheet.getSpreadsheetTimeZone();
  const rows=tab.getLastRow()>1?tab.getRange(2,1,tab.getLastRow()-1,19).getValues():[];
  const grouped=new Map(),warnings=[];
  rows.forEach((row,index)=>{
    const id=String(row[0]||'').trim();
    if(!id)return; // Formulas and cleared rows do not become transactions.
    if(!grouped.has(id))grouped.set(id,[]);
    grouped.get(id).push({row,number:index+2});
  });
  const entries=new Map();
  for(const [id,items] of grouped){
    try{
      const first=items[0].row;
      const date=value=>value instanceof Date?Utilities.formatDate(value,tz,'yyyy-MM-dd'):
        typeof value==='number'?Utilities.formatDate(new Date((value-25569)*86400000),'Etc/UTC','yyyy-MM-dd'):String(value||'').slice(0,10);
      const day=date(first[1]),memo=String(first[6]||'').trim();
      if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!memo)throw Error('Date and description are required.');
      let debit=0,credit=0,posters=new Set();
      const lines=items.map(({row})=>{
        if(date(row[1])!==day)throw Error('Entry lines have different dates.');
        const code=String(row[3]||''),account=chart.get(code);
        if(!account || account.name!==String(row[4]||'') || account.type!==String(row[5]||''))
          throw Error('Posting account differs from Accounts.');
        const dr=Number(row[7]||0),cr=Number(row[8]||0);
        if(!Number.isFinite(dr)||!Number.isFinite(cr)||dr<0||cr<0||(dr>0)===(cr>0)||
          Math.abs(Math.round(dr*100)-dr*100)>0.00001||Math.abs(Math.round(cr*100)-cr*100)>0.00001)throw Error('Invalid debit or credit.');
        debit+=dr;credit+=cr;
        posters.add(String(row[9]||''));
        return {code,name:account.name,type:account.type,debit:dr,credit:cr,
          lineMemo:String(row[6]||''),reference:String(row[2]||''),project:String(row[12]||''),category:String(row[14]||'')};
      });
      if(lines.length<2||debit!==credit||new Set(lines.map(l=>l.code)).size<2||posters.size>1)
        throw Error('Balance the entry across two accounts with one posting status.');
      const markers=items.map(({row})=>String(row[18]||''));
      entries.set(id,{id,book,date:day,memo,lines,draft:!first[9],
        marker:markers.every(x=>x===markers[0])?markers[0]:'',
        positions:items.map(x=>x.number),current:items.map(x=>x.row.slice(0,15))});
    }catch(error){warnings.push(book+' · '+id+': '+error.message);}
  }
  return {entries,warnings};
}

function syncSheetBook_(sheet,book,actor){
  const snapshot=personalSyncRpc_('snapshot');
  const tab=sheet.getSheetByName(book);
  const view=syncSheetEntries_(sheet,book);
  // An incomplete row must not stop unrelated edits or deletions. Keep its ID
  // visible to the comparison so a failed outbound write is never mistaken
  // for a user deletion.
  const rawIds=new Set(tab.getLastRow()>1?tab.getRange(2,1,tab.getLastRow()-1,1)
    .getDisplayValues().map(row=>String(row[0]||'').trim()).filter(Boolean):[]);
  const entries=new Map(snapshot.entries.filter(e=>e.book===book&&!e.summary&&!e.abandoned).map(e=>[e.id,e]));
  const groups=view.entries;
  let failed=Boolean(view.warnings.length);
  for(const warning of view.warnings)personalSyncRpc_('sheetFail',{book,id:warning.split(': ')[0].slice(book.length+3),error:warning});
  for(const [id,record] of groups){
    const prior=entries.get(id),current=record.current,marker=record.marker;
    const key=prior?.key;
    if(key && marker===key+'|'+prior.revision &&
       PropertiesService.getScriptProperties().getProperty('SYNC_'+key)===syncHash_(current)){
      if(syncPostedStatus_(tab,record.positions,prior,current))
        PropertiesService.getScriptProperties().setProperty('SYNC_'+key,
          syncHash_(record.positions.map(pos=>tab.getRange(pos,1,1,15).getValues()[0])));
      continue;
    }
    // Legacy rows without a marker are reconciled by the outbound queue. The
    // only unmarked groups uploaded here are genuinely absent from Supabase.
    if(prior && !marker)continue;
    const p={book,id,date:record.date,memo:record.memo,actor,draft:record.draft,
      baseRevision:marker && marker.split('|')[0]===key?marker.split('|')[1]:'',
      lines:record.lines};
    if(prior && !p.baseRevision){failed=true;personalSyncRpc_('sheetFail',{book,id,error:'Sheet identity marker differs from Supabase.',record:p});continue;}
    let result;
    try{result=personalSyncRpc_('sheetUpsert',p);}
    catch(error){failed=true;personalSyncRpc_('sheetFail',{book,id,error:String(error.message||error),record:p});continue;}
    if(result.conflict){failed=true;continue;}
    PropertiesService.getScriptProperties().setProperty('SYNC_'+result.key,syncHash_(current));
  }
  const pending=new Set(snapshot.pendingUpserts||[]);
  for(const link of snapshot.links.filter(l=>l.book===book && !rawIds.has(l.id) && !pending.has(l.entry_key))){
    if(!personalSyncRpc_('sheetDelete',{key:link.entry_key,revision:link.revision,book,id:link.id,actor}))failed=true;
  }
  if(!failed)personalSyncRpc_('clearSheetFailures',{book});
}
function personalSheetChange(e){
  if(!e?.source || !archivedWorkbook_(e.source))return;
  const actor=(e.user?.getEmail()||Session.getActiveUser().getEmail()||'').toLowerCase();
  if(!actor)throw Error('The Sheet editor must have a visible Google email.');
  const sheet=e.source;
  const book=e.range?.getSheet().getName();
  if(book && !bookNames_(sheet).includes(book) && book!=='Accounts')return;
  const lock=LockService.getScriptLock();lock.waitLock(15000);
  try{for(const name of book && book!=='Accounts'?[book]:bookNames_(sheet)){
    try{syncSheetBook_(sheet,name,actor);}
    catch(error){personalSyncRpc_('sheetFail',{book:name,id:'',error:String(error.message||error)});}
  }}
  finally{lock.releaseLock();}
}
function configurePersonalSync(){
  const sheet=personalSyncOwner_(),url='https://script.google.com/macros/s/AKfycbwzXcFQHMsQG3Ox1yPHE_2WAY3KdL38mx9UYHXOP8OsVAP9e4CP9YwrXo5DYPzZyg/exec';
  if(!url)throw Error('Deploy a web app running as the owner first.');
  const props=PropertiesService.getScriptProperties();
  const secret=props.getProperty('PERSONAL_SYNC_SECRET')||Utilities.getUuid()+Utilities.getUuid();
  personalSyncRpc_('configure',{url,secret});
  props.setProperty('PERSONAL_SYNC_SECRET',secret);
  const handlers=new Set(ScriptApp.getProjectTriggers().map(t=>t.getHandlerFunction()));
  if(!handlers.has('personalSheetChange')){
    ScriptApp.newTrigger('personalSheetChange').forSpreadsheet(sheet).onEdit().create();
    ScriptApp.newTrigger('personalSheetChange').forSpreadsheet(sheet).onChange().create();
  }
  // Reconciliation must be checked before activation and removal of the daily trigger.
  return personalSyncRpc_('requeue');
}
function activatePersonalSync(){
  const sheet=personalSyncOwner_(),actor=sheet.getOwner().getEmail().toLowerCase();
  for(const book of bookNames_(sheet))syncSheetBook_(sheet,book,actor);
  processPersonalSync();
  const snapshot=personalSyncRpc_('snapshot');
  if(snapshot.conflicts.length || snapshot.sheetFailures.length || personalSyncRpc_('batch').length)
    throw Error('Review sync errors and retry before activation. The 2 AM archive remains active.');
  for(const book of bookNames_(sheet)){
    const journal=syncSheetEntries_(sheet,book);
    if(journal.warnings.length)throw Error(journal.warnings.join('; '));
    const database=snapshot.entries.filter(e=>e.book===book&&!e.summary&&!e.abandoned);
    if(journal.entries.size!==database.length || database.some(e=>{
      const row=journal.entries.get(e.id);
      return !row || row.marker!==e.key+'|'+e.revision;
    }))throw Error('Journal reconciliation is incomplete for '+book+'. The 2 AM archive remains active.');
  }
  dailyPersonalArchive();
  personalSyncRpc_('activate');
  for(const trigger of ScriptApp.getProjectTriggers())
    if(trigger.getHandlerFunction()==='dailyPersonalArchive')ScriptApp.deleteTrigger(trigger);
}
