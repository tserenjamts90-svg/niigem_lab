'use strict';
// Тайлангийн XLSX болон хэвлэхэд зориулсан HTML - нэмэлт npm багц шаардлагагүй.
const zlib = require('node:zlib');
const TZ = 'Asia/Ulaanbaatar';
const xml = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
const html = xml;
const localParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23'
});
function localTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return {day:'',stamp:''};
  const parts = Object.fromEntries(localParts.formatToParts(date).filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  return {day,stamp:`${day} ${parts.hour}:${parts.minute}`};
}
function stats(rows) {
  const count=rows.length, percent=rows.map(r => r.percent);
  return {count, people:new Set(rows.map(r=>r.userId)).size, mean:count?percent.reduce((a,b)=>a+b,0)/count:0, best:count?percent.reduce((a,b)=>Math.max(a,b),0):0};
}
function filterResults(db, user, params) {
  let users = db.users;
  if(user.role === 'admin') { /* all registered users */ }
  else if(user.role === 'teacher' && user.access?.manageStudents === true) {
    users = users.filter(u => (u.role === 'student' && u.createdBy === user.id && user.access?.manageStudents===true) || u.id === user.id);
  } else users = users.filter(u => u.id === user.id);
  const visibleIds = new Set(users.map(u=>u.id));
  const requestedUser = params.get('userId') || '';
  if(requestedUser && !visibleIds.has(requestedUser)) return {error:'Энэ хэрэглэгчийн үр дүнг харах эрхгүй.'};
  const requestedRole = params.get('role') || '';
  if(requestedRole && !['student','teacher','admin'].includes(requestedRole))return {error:'Хэрэглэгчийн төрөл буруу байна.'};
  const from = params.get('from') || '',to = params.get('to') || '';
  if((from&&!/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to&&!/^\d{4}-\d{2}-\d{2}$/.test(to)) || (from&&to&&from>to))return {error:'Огнооны шүүлтүүр буруу байна.'};
  const userMap = new Map(users.map(u=>[u.id,u]));
  const rows=(Array.isArray(db.results)?db.results:[]).filter(r=>{
    const u=userMap.get(r.userId);
    if(!u||requestedUser&&r.userId!==requestedUser||requestedRole&&u.role!==requestedRole)return false;
    const day = localTime(r.date).day;
    return (!from || day>=from) && (!to || day<=to);
  }).map(r=>{
    const u=userMap.get(r.userId);
    return {id:r.id,userId:r.userId,full:u.full,email:u.email||u.username||'',role:u.role,
      date:r.date,quizId:r.quizId||null,quizTitle:r.quizTitle||'Өмнөх сорил',correct:r.correct,total:r.total,earnedPoints:Number.isFinite(r.earnedPoints)?r.earnedPoints:r.correct,maxPoints:Number.isFinite(r.maxPoints)?r.maxPoints:r.total,percent:(Number.isFinite(r.maxPoints)&&r.maxPoints>0&&Number.isFinite(r.earnedPoints)?r.earnedPoints/r.maxPoints:(r.total>0?r.correct/r.total:0))*100,mistakes:Array.isArray(r.mistakes)?r.mistakes:null};
  }).sort((a,b)=>new Date(b.date)-new Date(a.date));
  return {rows, summary:stats(rows)};
}
function crc32(bytes) {
  let crc=0xffffffff;
  for(const byte of bytes) {crc^=byte;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
  return (crc^0xffffffff)>>>0;
}
// Simple ZIP writer for Office Open XML (.xlsx)
function zip(entries) {
  const local=[], central=[];let offset=0;
  for(const [name,content] of entries) {
    const filename=Buffer.from(name),raw=Buffer.from(content,'utf8'),packed=zlib.deflateRawSync(raw),crc=crc32(raw);
    const head=Buffer.alloc(30);head.writeUInt32LE(0x04034b50,0);head.writeUInt16LE(20,4);head.writeUInt16LE(0,6);head.writeUInt16LE(8,8);
    head.writeUInt32LE(crc,14);head.writeUInt32LE(packed.length,18);head.writeUInt32LE(raw.length,22);head.writeUInt16LE(filename.length,26);
    local.push(head,filename,packed);
    const dir=Buffer.alloc(46);dir.writeUInt32LE(0x02014b50,0);dir.writeUInt16LE(20,4);dir.writeUInt16LE(20,6);dir.writeUInt16LE(0,8);dir.writeUInt16LE(8,10);
    dir.writeUInt32LE(crc,16);dir.writeUInt32LE(packed.length,20);dir.writeUInt32LE(raw.length,24);dir.writeUInt16LE(filename.length,28);dir.writeUInt32LE(offset,42);
    central.push(dir,filename);offset+=head.length+filename.length+packed.length;
  }
  const centralBuffer=Buffer.concat(central),footer=Buffer.alloc(22);footer.writeUInt32LE(0x06054b50,0);footer.writeUInt16LE(entries.length,8);footer.writeUInt16LE(entries.length,10);footer.writeUInt32LE(centralBuffer.length,12);footer.writeUInt32LE(offset,16);
  return Buffer.concat([...local,centralBuffer,footer]);
}
function colLetter(index){let str='';for(let n=index+1;n>0;n=Math.floor((n-1)/26))str=String.fromCharCode(65+(n-1)%26)+str;return str;}
function cell(value, row, col, style=0) {
  const ref=`${colLetter(col)}${row}`;
  if(typeof value==='number'&&Number.isFinite(value))return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
  const safe=String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'');
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(safe)}</t></is></c>`;
}
function sheet(rows,widths,freeze=1,autofilter=false,mergeTitle=false) {
  const colXml=widths.map((w,i)=>`<col min="${i+1}" max="${i+1}" width="${w}" customWidth="1"/>`).join('');
  const rowXml=rows.map((r,i)=>`<row r="${i+1}"${i===0?' ht="30" customHeight="1"':''}>${r.map((v,j)=>cell(v.v,i+1,j,v.s||0)).join('')}</row>`).join('');
  const bottom=rows.length||1, right=colLetter(widths.length-1);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${right}${bottom}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="${freeze}" topLeftCell="A${freeze+1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="19"/><cols>${colXml}</cols><sheetData>${rowXml}</sheetData>${mergeTitle?'<mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>':''}${autofilter?`<autoFilter ref="A1:${right}${bottom}"/>`:''}<pageMargins left="0.4" right="0.4" top="0.6" bottom="0.6" header="0.3" footer="0.3"/></worksheet>`;
}
const V=(v,s=0)=>({v,s});
function xlsxReport(rows,summary,filters={}) {
  const header=['№','Овог нэр','Имэйл','Төрөл','Тестийн нэр','Огноо (УБ)','Зөв','Нийт','Авсан оноо','Боломжит оноо','Хувь','Алдсан №'];
  const kind={admin:'Админ',teacher:'Багш',student:'Сурагч'};
  const detail=[header.map(v=>V(v,2))];
  rows.forEach((r,i)=>detail.push([V(i+1,0),V(r.full),V(r.email),V(kind[r.role]||r.role),V(r.quizTitle),V(localTime(r.date).stamp),V(r.correct,3),V(r.total,3),V(r.earnedPoints,3),V(r.maxPoints,3),V(r.percent/100,4),V(r.mistakes===null?'Хуучин дүн':r.mistakes.map(m=>m.number).join(', ')||'Алдаа байхгүй')]));
  const mistakesRows=[['№','Овог нэр','Имэйл','Тестийн нэр','Тест огноо','Асуултын №','Бүлэг','Асуулт','Сурагчийн хариулт','Зөв хариу','Алдсан оноо'].map(x=>V(x,2))];
  rows.forEach((r,i)=>{
    if(r.mistakes===null){mistakesRows.push([V(i+1),V(r.full),V(r.email),V(r.quizTitle),V(localTime(r.date).stamp),V('—'),V('—'),V('Хуучин үр дүнд асуултын дэлгэрэнгүй хадгалагдаагүй'),V('—'),V('—'),V('—')]);return}
    r.mistakes.forEach(m=>mistakesRows.push([V(i+1),V(r.full),V(r.email),V(r.quizTitle),V(localTime(r.date).stamp),V(m.number,3),V(m.category),V(m.question),V(m.yourAnswer),V(m.correctAnswer),V(m.points,3)]));
  });
  const summaryRows=[
    [V('НИЙГЭМLAB · ТЕСТИЙН ҮР ДҮНГИЙН ТАЙЛАН',1),V('')],
    [V('Бэлтгэсэн огноо',2),V(localTime(new Date()).stamp)],
    [V('Нийт оролдлого',2),V(summary.count,3)],
    [V('Оролцогчдын тоо',2),V(summary.people,3)],
    [V('Дундаж оноо',2),V(summary.mean/100,4)],
    [V('Хамгийн өндөр оноо',2),V(summary.best/100,4)],
    [V('Эхлэх өдөр',2),V(filters.from||'Бүгд')],
    [V('Дуусах өдөр',2),V(filters.to||'Бүгд')],
    [V('Төрлийн шүүлтүүр',2),V(({student:'Сурагч',teacher:'Багш',admin:'Админ'})[filters.role]||'Бүгд')],
    [V('Тайлбар',2),V('Дэлгэрэнгүй үр дүнг дараагийн хуудсаас үзнэ үү.')]
  ];
  const entries=[
    ['[Content_Types].xml',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ['_rels/.rels',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Тайлан" sheetId="1" r:id="rId1"/><sheet name="Үр дүн" sheetId="2" r:id="rId2"/><sheet name="Алдсан асуултууд" sheetId="3" r:id="rId3"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="3"><font><sz val="11"/><name val="Aptos"/></font><font><b/><sz val="16"/><color rgb="FFFFFFFF"/><name val="Aptos"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Aptos"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF234A8D"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="2" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`],
    ['xl/worksheets/sheet1.xml',sheet(summaryRows,[41,60],1,false,true)],
    ['xl/worksheets/sheet2.xml',sheet(detail,[8,29,38,15,40,22,11,10,14,16,12,28],1,true)],
    ['xl/worksheets/sheet3.xml',sheet(mistakesRows,[8,30,40,40,22,14,23,56,42,42,16],1,true)]
  ];
  return zip(entries);
}
function printReport(rows,summary) {
  const kind={admin:'Админ',teacher:'Багш',student:'Сурагч'};
  const line=rows.map((r,i)=>`<tr><td>${i+1}</td><td>${html(r.full)}</td><td>${html(r.email)}</td><td>${kind[r.role]||html(r.role)}</td><td>${html(r.quizTitle)}</td><td>${html(localTime(r.date).stamp)}</td><td>${r.correct}/${r.total}</td><td>${r.earnedPoints}/${r.maxPoints}</td><td>${r.percent.toFixed(1)}%</td><td>${r.mistakes===null?'Хуучин дүн':html(r.mistakes.map(m=>m.number).join(', ')||'—')}</td></tr>`).join('');
  const errorRows=rows.flatMap(r=>r.mistakes===null?[`<tr><td>${html(r.full)}</td><td>${html(r.quizTitle)}</td><td>${html(localTime(r.date).stamp)}</td><td>—</td><td colspan="5">Хуучин тестийн асуултын дэлгэрэнгүй хадгалагдаагүй.</td></tr>`] : r.mistakes.map(m=>`<tr><td>${html(r.full)}</td><td>${html(r.quizTitle)}</td><td>${html(localTime(r.date).stamp)}</td><td>${m.number}</td><td>${html(m.category)}</td><td>${html(m.question)}</td><td>${html(m.yourAnswer)}</td><td>${html(m.correctAnswer)}</td><td>${m.points}</td></tr>`)).join('');
  return `<!doctype html><html lang="mn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>НийгэмLab · Тестийн тайлан</title><style>
  *{box-sizing:border-box}body{font-family:Arial,"Segoe UI",sans-serif;color:#14213d;margin:28px;font-size:12px}header{border-bottom:2px solid #234a8d;padding-bottom:14px;margin-bottom:20px}h1{margin:0 0 6px;font-size:23px;color:#234a8d}p{margin:3px 0}.actions{margin-bottom:18px}.actions button{background:#234a8d;color:#fff;padding:10px 18px;border:0;border-radius:7px;cursor:pointer}.summary{display:flex;gap:12px;flex-wrap:wrap;margin:20px 0}.metric{padding:12px 16px;border:1px solid #dbe3ef;border-radius:8px;min-width:130px}.metric strong{display:block;font-size:20px}table{width:100%;border-collapse:collapse;font-size:11px}th,td{border-bottom:1px solid #d9e1ed;padding:9px 6px;vertical-align:top;text-align:left;overflow-wrap:anywhere}th{background:#edf3ff;color:#234a8d}tr{break-inside:avoid}thead{display:table-header-group}footer{margin-top:16px;color:#64748b}@page{size:A4 landscape;margin:12mm}@media print{body{margin:0}.actions{display:none}.summary{margin:12px 0}.metric{padding:8px 12px}}
  </style><script src="/print.js" defer></script></head><body><div class="actions"><button type="button" id="printButton">Хэвлэх / PDF болгон хадгалах</button></div><header><h1>НИЙГЭМLAB · ТЕСТИЙН ҮР ДҮН</h1><p>Тайлан үүсгэсэн: ${html(localTime(new Date()).stamp)} (Улаанбаатарын цагаар)</p></header><div class="summary"><div class="metric">Нийт тест<strong>${summary.count}</strong></div><div class="metric">Оролцогч<strong>${summary.people}</strong></div><div class="metric">Дундаж<strong>${summary.mean.toFixed(1)}%</strong></div><div class="metric">Дээд оноо<strong>${summary.best.toFixed(1)}%</strong></div></div><table><thead><tr><th>№</th><th>Овог нэр</th><th>Имэйл</th><th>Төрөл</th><th>Тестийн нэр</th><th>Огноо (УБ)</th><th>Зөв / Нийт</th><th>Оноо</th><th>Хувь</th><th>Алдсан №</th></tr></thead><tbody>${line||'<tr><td colspan="10">Энэ шүүлтүүрээр үр дүн олдсонгүй.</td></tr>'}</tbody></table><h2>Алдсан асуултын дэлгэрэнгүй / зөв хариу</h2><p>Алдаа гаргаагүй тестийн мөр орохгүй. Хуучин үр дүнд хариултын мэдээлэл байхгүй байж болно.</p><table><thead><tr><th>Нэр</th><th>Тестийн нэр</th><th>Огноо</th><th>№</th><th>Бүлэг</th><th>Асуулт</th><th>Тухайн хариу</th><th>Зөв хариу</th><th>Алдсан оноо</th></tr></thead><tbody>${errorRows||'<tr><td colspan="9">Алдсан асуулт байхгүй.</td></tr>'}</tbody></table><footer>Тайланг зөвхөн эрх бүхий хэрэглэгчид харах боломжтой.</footer></body></html>`;
}
module.exports={zip,xml,filterResults, xlsxReport, printReport, localTime};
