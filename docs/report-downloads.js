/* Shared report models for the screen, CSV and styled Excel. No ledger writes. */
((root)=>{'use strict';
const cents=n=>Math.round((Number(n)||0)*100),sum=(rows,key)=>rows.reduce((n,r)=>n+cents(r[key]),0),net=rows=>sum(rows,'debit')-sum(rows,'credit');
const key=r=>r.groupKey||JSON.stringify([r.book,r.id]);
function groups(rows){const map=new Map();for(const r of rows){const k=key(r);if(!map.has(k))map.set(k,[]);map.get(k).push(r);}return [...map.values()];}
const count=rows=>groups(rows).reduce((n,g)=>n+(Number(g[0].entryCount)||1),0);
const status=r=>r.summary?'Archived summary':r.sheetDraft?'Balanced draft':'Posted';
function model(name,scope={}){return {name,scope,summary:[],headers:[],records:[],groupRows:[],totalRows:[],moneyColumns:[]};}
function total(m,row){m.totalRows.push(m.records.length);m.records.push(row);}
function start(m,row){m.groupRows.push(m.records.length);m.records.push(row);}
function journal(entries,scope={}){
 const m=model('Journal',scope);m.headers=['Entry ID','Date','Book','Description','Account code','Account name','Type','Debit (LAK)','Credit (LAK)','Status','Posted by','Reference'];m.moneyColumns=[7,8];
 m.summary=[['Entries represented',count(entries)],['Entry groups',groups(entries).length],['Journal lines',entries.length],['Balanced draft groups',groups(entries).filter(g=>g[0].sheetDraft).length],['Total debit (LAK)',sum(entries,'debit')/100],['Total credit (LAK)',sum(entries,'credit')/100],['Debit less credit (LAK)',net(entries)/100]];
 for(const g of groups(entries).sort((a,b)=>a[0].date.localeCompare(b[0].date)||a[0].id.localeCompare(b[0].id))){
  g.forEach((r,i)=>{if(!i)m.groupRows.push(m.records.length);m.records.push([r.id,r.date,r.book,r.lineMemo||r.memo,r.code,r.name,r.type,Number(r.debit)||0,Number(r.credit)||0,status(r),r.by||'',r.reference||'']);});
  total(m,[g[0].id,'',g[0].book,'Entry total','','','',sum(g,'debit')/100,sum(g,'credit')/100,'','','']);m.records.push([]);
 }
 return m;
}
function accounts(data,book){const rows=data.accounts.filter(a=>a.book===undefined||a.book===book),m=model('Chart of accounts',{book});m.headers=['Book','Code','Account name','Classification','Parent code','Use','Cash / bank'];m.summary=[['Accounts',rows.length],['Posting accounts',rows.filter(a=>a.use==='Posting').length],['Account groups',rows.filter(a=>a.use==='Group').length]];m.records=rows.map(a=>[book,a.code,a.name,a.type,a.parent||'',a.use,a.role||'']);return m;}
function financial(data,{kind='Trial balance',book='',from='',to='',basis='All balanced entries',assetKeys=[]}={}){
 const asOf=kind==='Balance sheet',m=model(kind,{book:book||'All books',from:asOf?'Beginning':from||'Beginning',to:to||'All dates',basis});
 const all=data.entries.filter(r=>(basis!=='Posted only'||!r.sheetDraft)&&(!book||r.book===book)&&(!to||r.date<=to));
 const rows=all.filter(r=>asOf||!from||r.date>=from),prior=all.filter(r=>!asOf&&from&&r.date<from);
 const books=[...new Set([...data.books,...all.map(r=>r.book)])].filter(b=>!book||b===book);
 const chart=b=>data.accounts.filter(a=>(a.book===undefined||a.book===b)&&a.use==='Posting');
 const typed=t=>net(rows.filter(r=>r.type===t))/100,inc=-typed('Income'),exp=typed('Expense');
 if(kind==='Income and expenses'||asOf){
  m.headers=['Book','Classification','Code','Account','Amount (LAK)'];m.moneyColumns=[4];
  const types=asOf?['Asset','Liability','Equity']:['Income','Expense'];
  for(const b of books)for(const t of types){let first=true;for(const a of chart(b).filter(a=>a.type===t)){const n=net(rows.filter(r=>r.book===b&&r.code===a.code))/100*(t==='Income'||t==='Liability'||t==='Equity'?-1:1);if(!n)continue;if(first)m.groupRows.push(m.records.length);first=false;m.records.push([b,t,a.code,a.name,n]);}}
  if(asOf){const assets=typed('Asset'),liabilities=-typed('Liability'),equity=-typed('Equity');m.summary=[['Assets (LAK)',assets],['Liabilities (LAK)',liabilities],['Equity before earnings (LAK)',equity],['Accumulated earnings (LAK)',inc-exp],['Liabilities + equity + earnings (LAK)',liabilities+equity+inc-exp],['Balance sheet difference (LAK)',Math.round((assets-liabilities-equity-inc+exp)*100)/100]];}
  else m.summary=[['Income (LAK)',inc],['Expenses (LAK)',exp],['Net income / (loss) (LAK)',Math.round((inc-exp)*100)/100]];
 }else if(kind==='General ledger'){
  m.headers=['Book','Code','Account','Date','Entry ID','Description','Reference','Debit (LAK)','Credit (LAK)','Running balance (LAK)','Status'];m.moneyColumns=[7,8,9];
  let opening=0,closing=0;for(const b of books)for(const a of chart(b)){const pre=net(prior.filter(r=>r.book===b&&r.code===a.code)),lines=rows.filter(r=>r.book===b&&r.code===a.code).sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));if(!pre&&!lines.length)continue;opening+=pre;let running=pre;start(m,[b,a.code,a.name,from||'','', 'Opening balance','',0,0,pre/100,'']);for(const r of lines){running+=cents(r.debit)-cents(r.credit);m.records.push([b,a.code,a.name,r.date,r.id,r.lineMemo||r.memo,r.reference||'',Number(r.debit)||0,Number(r.credit)||0,running/100,status(r)]);}total(m,[b,a.code,a.name,to||'','','Account total / closing','',sum(lines,'debit')/100,sum(lines,'credit')/100,running/100,'']);m.records.push([]);closing+=running;}
  m.summary=[['Entries represented in period',count(rows)],['Period journal lines',rows.length],['Opening debit less credit (LAK)',opening/100],['Period debit (LAK)',sum(rows,'debit')/100],['Period credit (LAK)',sum(rows,'credit')/100],['Closing debit less credit (LAK)',closing/100]];
 }else if(kind==='Fixed assets'){
  m.headers=['Book','Code','Fixed asset account','Opening balance (LAK)','Debits / additions (LAK)','Credits / reductions (LAK)','Closing balance (LAK)'];m.moneyColumns=[3,4,5,6];
  const selected=new Set(assetKeys);let opening=0,debit=0,credit=0,closing=0,selectedCount=0;
  for(const b of books){let first=true;for(const a of chart(b).filter(a=>a.type==='Asset'&&selected.has(JSON.stringify([b,a.code])))){selectedCount++;const ls=rows.filter(r=>r.book===b&&r.code===a.code),o=net(prior.filter(r=>r.book===b&&r.code===a.code)),d=sum(ls,'debit'),c=sum(ls,'credit');if(first)m.groupRows.push(m.records.length);first=false;m.records.push([b,a.code,a.name,o/100,d/100,c/100,(o+d-c)/100]);opening+=o;debit+=d;credit+=c;closing+=o+d-c;}}
  m.summary=[['Selected fixed asset accounts',selectedCount],['Opening balance (LAK)',opening/100],['Debits / additions (LAK)',debit/100],['Credits / reductions (LAK)',credit/100],['Closing carrying balance (LAK)',closing/100]];
  total(m,['','','Total',opening/100,debit/100,credit/100,closing/100]);
 }else{
  m.headers=['Book','Code','Account','Opening debit (LAK)','Opening credit (LAK)','Period debit (LAK)','Period credit (LAK)','Closing debit (LAK)','Closing credit (LAK)'];m.moneyColumns=[3,4,5,6,7,8];const totals=Array(6).fill(0);
  for(const b of books){let first=true;const bt=Array(6).fill(0);for(const a of chart(b)){const ls=rows.filter(r=>r.book===b&&r.code===a.code),o=net(prior.filter(r=>r.book===b&&r.code===a.code)),d=sum(ls,'debit'),c=sum(ls,'credit'),v=o+d-c;if(!o&&!d&&!c)continue;const n=[Math.max(o,0),Math.max(-o,0),d,c,Math.max(v,0),Math.max(-v,0)];n.forEach((x,i)=>{bt[i]+=x;totals[i]+=x;});if(first)m.groupRows.push(m.records.length);first=false;m.records.push([b,a.code,a.name,...n.map(x=>x/100)]);}total(m,[b,'','Book total',...bt.map(x=>x/100)]);m.records.push([]);}
  m.summary=[['Opening debit (LAK)',totals[0]/100],['Opening credit (LAK)',totals[1]/100],['Period debit (LAK)',totals[2]/100],['Period credit (LAK)',totals[3]/100],['Closing debit (LAK)',totals[4]/100],['Closing credit (LAK)',totals[5]/100],['Closing difference (LAK)',(totals[4]-totals[5])/100]];
 }
 return m;
}
function expense(entries,{book='',month}={}){const rows=entries.filter(r=>!r.sheetDraft&&r.type==='Expense'&&(!book||r.book===book)&&r.date.startsWith(month+'-')),m=model('Expense report',{book:book||'All books',month,basis:'Posted only'});m.headers=['Book','Account code','Account','Date','Entry ID','Description','Reference','Debit (LAK)','Credit / refund (LAK)','Net expense (LAK)'];m.moneyColumns=[7,8,9];m.summary=[['Entries represented',count(rows)],['Expense lines',rows.length],['Expense debit (LAK)',sum(rows,'debit')/100],['Refunds / credits (LAK)',sum(rows,'credit')/100],['Net expenses (LAK)',net(rows)/100]];const map=new Map();for(const r of rows){const k=JSON.stringify([r.book,r.code]);if(!map.has(k))map.set(k,[]);map.get(k).push(r);}for(const g of map.values()){g.forEach((r,i)=>{if(!i)m.groupRows.push(m.records.length);m.records.push([r.book,r.code,r.name,r.date,r.id,r.lineMemo||r.memo,r.reference||'',Number(r.debit)||0,Number(r.credit)||0,(cents(r.debit)-cents(r.credit))/100]);});total(m,[g[0].book,g[0].code,g[0].name,'','','Account total','',sum(g,'debit')/100,sum(g,'credit')/100,net(g)/100]);m.records.push([]);}return m;}
function monthEnd(month,today){const last=month+'-'+String(new Date(Number(month.slice(0,4)),Number(month.slice(5,7)),0).getDate()).padStart(2,'0');return today&&today<last?today:last;}
function classificationTotals(entries,{book,from='',to='',basis='All balanced entries'}={}){
 const totals={Asset:0,Liability:0,Equity:0,Income:0,Expense:0};
 const opening={Asset:0,Liability:0,Equity:0,Income:0,Expense:0};
 let equityLines=0,equityIsOpening=true;
 for(const r of entries){
  if(r.book!==book||(basis==='Posted only'&&r.sheetDraft)||(to&&r.date>to)||!(r.type in totals))continue;
  const amount=cents(r.debit)-cents(r.credit);
  const signed=['Liability','Equity','Income'].includes(r.type)?-amount:amount;
  if(from&&r.date<from)opening[r.type]+=signed;
  if((r.type==='Income'||r.type==='Expense')&&from&&r.date<from)continue;
  if(r.type==='Equity'&&(!from||r.date>=from)){
   equityLines++;
   if(!/opening balance|beginning balance/i.test(r.name||''))equityIsOpening=false;
  }
  totals[r.type]+=signed;
 }
 const openingFunds=opening.Asset-opening.Liability;
 const currentSurplus=totals.Income-totals.Expense;
 const available=totals.Asset-totals.Liability;
 const equityChange=totals.Equity-opening.Equity;
 const rows=[['Income this period',totals.Income],['Expenses this period',totals.Expense],
  [equityLines&&equityIsOpening?'Opening balance (equity)':'Equity change',equityChange],
  ['Assets at close',totals.Asset],['Liabilities at close',totals.Liability],
  ['Funds available after liabilities',available]];
 const difference=available-(openingFunds+equityChange+currentSurplus);
 if(from&&difference)rows.push(['Reconciliation difference',difference]);
 return rows.filter(([,value])=>value!==0);
}
function openingAssetAmount(rows){
 return groups(rows).reduce((total,lines)=>{
  if(lines[0].summary)return total+cents(lines[0].openingAmount);
  const assets=lines.filter(r=>r.type==='Asset'),other=lines.filter(r=>r.type!=='Asset');
  if(!assets.length||!other.length||!other.every(r=>r.type==='Equity'&&/opening balance|beginning balance/i.test(r.name||'')))return total;
  const assetNet=net(assets),equityNet=-net(other);
  return total+(assetNet>0&&assetNet===equityNet?assetNet:0);
 },0);
}
function monthly(data,{book,month,basis,today=data.today}){const from=month+'-01',to=monthEnd(month,today),m=financial(data,{kind:'Income and expenses',book,from,to,basis});m.name='Monthly financial report';m.scope.month=month;const assets=new Set(data.accounts.filter(a=>(a.book===undefined||a.book===book)&&a.use==='Posting'&&a.type==='Asset').map(a=>a.code)),all=data.entries.filter(r=>r.book===book&&(basis!=='Posted only'||!r.sheetDraft)),assetLines=all.filter(r=>assets.has(r.code)),inMonth=assetLines.filter(r=>r.date>=from&&r.date<=to),prior=net(assetLines.filter(r=>r.date<from)),openingEntry=openingAssetAmount(all.filter(r=>r.date>=from&&r.date<=to));m.summary.unshift(['Opening asset balance (LAK)',(prior+openingEntry)/100],['Asset additions (LAK)',(sum(inMonth,'debit')-openingEntry)/100],['Asset reductions (LAK)',sum(inMonth,'credit')/100],['Closing asset balance (LAK)',(prior+net(inMonth))/100]);m.summary.push(...classificationTotals(data.entries,{book,from,to,basis}).filter(([label])=>!['Assets at close','Income this period','Expenses this period'].includes(label)).map(([label,value])=>[label+' (LAK)',value/100]));m.summary.push(['Posted entries represented',count(all.filter(r=>!r.sheetDraft&&r.date>=from&&r.date<=to))],['Balanced draft groups',groups(all.filter(r=>r.sheetDraft&&r.date>=from&&r.date<=to)).length]);return m;}
function rows(m){return [[m.name],...Object.entries(m.scope).map(([k,v])=>[{book:'Book',from:'From',to:'Through',basis:'Entry status',month:'Month'}[k]||k,v]),[],['Summary','Value'],...m.summary,[],m.headers,...m.records];}
const xml=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c])).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'');
const column=n=>{let s='';for(n++;n;n=Math.floor(n/26)){n--;s=String.fromCharCode(65+n%26)+s;}return s;};
// Small standard ZIP writer (stored entries) keeps downloads available offline.
function zip(files){const enc=new TextEncoder(),parts=[],central=[];let offset=0;const table=Array.from({length:256},(_,n)=>{for(let k=0;k<8;k++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});const crc=b=>{let c=0xffffffff;for(const n of b)c=table[(c^n)&255]^(c>>>8);return (c^0xffffffff)>>>0;};const header=(size,fields)=>{const b=new Uint8Array(size),v=new DataView(b.buffer);for(const [at,n,bytes] of fields)v[bytes===2?'setUint16':'setUint32'](at,n,true);return b;};for(const [path,value] of Object.entries(files)){const name=enc.encode(path),body=enc.encode(value),check=crc(body),local=header(30,[[0,0x04034b50,4],[4,20,2],[6,0x800,2],[14,check,4],[18,body.length,4],[22,body.length,4],[26,name.length,2]]);parts.push(local,name,body);central.push(header(46,[[0,0x02014b50,4],[4,20,2],[6,20,2],[8,0x800,2],[16,check,4],[20,body.length,4],[24,body.length,4],[28,name.length,2],[42,offset,4]]),name);offset+=local.length+name.length+body.length;}const size=central.reduce((n,b)=>n+b.length,0);return new Blob([...parts,...central,header(22,[[0,0x06054b50,4],[8,Object.keys(files).length,2],[10,Object.keys(files).length,2],[12,size,4],[16,offset,4]])],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});}
function xlsx(m){
 const sheetRows=rows(m),headerIndex=sheetRows.length-m.records.length-1,summaryStart=Object.keys(m.scope).length+3,group=new Set(m.groupRows.map(i=>headerIndex+1+i)),totalSet=new Set(m.totalRows.map(i=>headerIndex+1+i));
 const cell=(v,r,c)=>{const numeric=typeof v==='number'&&Number.isFinite(v),monetary=numeric&&(r>headerIndex?m.moneyColumns.includes(c):r>=summaryStart&&r<summaryStart+m.summary.length&&/\(LAK\)/.test(sheetRows[r][0]));let s=r===0?1:r===headerIndex||r===summaryStart-1?2:group.has(r)?monetary?5:4:totalSet.has(r)?monetary?7:6:monetary?3:0;return '<c r="'+column(c)+(r+1)+'" s="'+s+'"'+(numeric?'':' t="inlineStr"')+'>'+(numeric?'<v>'+v+'</v>':'<is><t xml:space="preserve">'+xml(v)+'</t></is>')+'</c>';};
 const cols=m.headers.map((h,i)=>'<col min="'+(i+1)+'" max="'+(i+1)+'" width="'+(/description|account name|fixed asset account/i.test(h)?38:/Account$/.test(h)?30:/LAK/.test(h)?23:/ID|Date|Status/.test(h)?20:22)+'" customWidth="1"/>').join('');
 const sheet='<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="'+(headerIndex+1)+'" topLeftCell="A'+(headerIndex+2)+'" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="21"/><cols>'+cols+'</cols><sheetData>'+sheetRows.map((row,r)=>'<row r="'+(r+1)+'"'+(r===0?' ht="32" customHeight="1"':'')+'>'+row.map((v,c)=>cell(v,r,c)).join('')+'</row>').join('')+'</sheetData><pageMargins left="0.3" right="0.3" top="0.4" bottom="0.4" header="0.2" footer="0.2"/><pageSetup orientation="landscape" paperSize="9" fitToWidth="1" fitToHeight="0"/></worksheet>';
 const styles='<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00;(#,##0.00);–"/></numFmts><fonts count="3"><font><sz val="11"/><name val="Calibri"/><color rgb="FF282D28"/></font><font><b/><sz val="11"/><name val="Calibri"/><color rgb="FF075C58"/></font><font><b/><sz val="15"/><name val="Calibri"/><color rgb="FF075C58"/></font></fonts><fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE0EFE8"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF1ECDF"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border/><border><top style="thin"><color rgb="FFB6C8BC"/></top><bottom style="thin"><color rgb="FFB6C8BC"/></bottom></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="8">'+[[0,0,0,0],[0,2,0,0],[0,1,2,1],[164,0,0,0],[0,1,2,1],[164,1,2,1],[0,1,3,1],[164,1,3,1]].map(([n,f,fill,b])=>'<xf numFmtId="'+n+'" fontId="'+f+'" fillId="'+fill+'" borderId="'+b+'" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>').join('')+'</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
 return zip({'[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>','_rels/.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>','xl/workbook.xml':'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="'+xml(m.name.slice(0,31))+'" sheetId="1" r:id="rId1"/></sheets></workbook>','xl/_rels/workbook.xml.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>','xl/worksheets/sheet1.xml':sheet,'xl/styles.xml':styles});
}
root.LedgerDownloads={journal,accounts,financial,expense,monthly,monthEnd,classificationTotals,openingAssetAmount,rows,xlsx};
})(typeof window==='object'?window:globalThis);
