'use strict';
// Bulk question import. No external packages. All output passes the quiz's existing server validation before being saved.
const zlib = require('node:zlib');
const {execFile} = require('node:child_process');
const CATEGORIES = ['Нийгэм','Социологи','Улс төр','Эдийн засаг','Эрх зүй','Олон улсын харилцаа','Соёл','Философи','Логик','Монголын эртний түүх','Монголын дундад зууны түүх','Монголын шинэ үеийн түүх','Монголын орчин үеийн түүх','Дэлхийн түүх'];
const MAX_INPUT=2*1024*1024,MAX_UNCOMPRESSED=8*1024*1024;
const MAX_DOCUMENT=8*1024*1024,MAX_DOCUMENT_XML=12*1024*1024;
const MAX_PDF_PAGES=40;
const xmlUnescape=s=>String(s||'').replace(/&(?:amp|lt|gt|quot|apos|#x[0-9a-f]+|#\d+);/gi,m=>{
  const entities={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"};
  if(entities[m])return entities[m];const n=m[2].toLowerCase()==='x'?parseInt(m.slice(3,-1),16):parseInt(m.slice(2,-1),10);
  return Number.isInteger(n)&&n>=0&&n<=0x10ffff?String.fromCodePoint(n):m;
});
function zipEntry(buf,name,opts={}){
  const maxInput=opts.maxInput||MAX_INPUT,maxOutput=opts.maxOutput||MAX_UNCOMPRESSED;
  if(buf.length>maxInput)throw Error('Файлын хэмжээ зөвшөөрөгдөх дээд хэмжээнээс их байна.');
  let eocd=-1;
  for(let i=buf.length-22;i>=Math.max(0,buf.length-65557);i--)if(buf.readUInt32LE(i)===0x06054b50){eocd=i;break}
  if(eocd<0)throw Error('Excel файл гэмтсэн эсвэл XLSX биш байна.');
  const count=buf.readUInt16LE(eocd+10),start=buf.readUInt32LE(eocd+16);
  if(count>1000||start>=buf.length)throw Error('Excel файлын бүтэц дэмжигдэхгүй байна.');
  let offset=start;
  for(let i=0;i<count;i++){
    if(offset+46>buf.length||buf.readUInt32LE(offset)!==0x02014b50)throw Error('Excel ZIP бүтэц гэмтсэн байна.');
    const method=buf.readUInt16LE(offset+10),compSize=buf.readUInt32LE(offset+20),size=buf.readUInt32LE(offset+24),len=buf.readUInt16LE(offset+28),extra=buf.readUInt16LE(offset+30),comment=buf.readUInt16LE(offset+32),local=buf.readUInt32LE(offset+42);
    const filename=buf.toString('utf8',offset+46,offset+46+len);
    offset+=46+len+extra+comment;
    if(filename!==name)continue;
    if(size>maxOutput||compSize>maxInput||local+30>buf.length||buf.readUInt32LE(local)!==0x04034b50)throw Error('Excel доторх мэдээлэл хэт том эсвэл гэмтсэн байна.');
    const startData=local+30+buf.readUInt16LE(local+26)+buf.readUInt16LE(local+28);
    if(startData+compSize>buf.length)throw Error('Excel файл гэмтсэн байна.');
    const raw=buf.subarray(startData,startData+compSize);
    const result=method===0?raw:method===8?zlib.inflateRawSync(raw,{maxOutputLength:maxOutput}):null;
    if(!result||result.length!==size)throw Error('Excel-ийн шахалтын формат дэмжигдэхгүй байна.');
    return result.toString('utf8');
  }
  return null;
}
function xmlTexts(fragment){const texts=[];for(const match of fragment.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g))texts.push(xmlUnescape(match[1]));return texts.join('');}
function excelRows(buf){
  const sheet=zipEntry(buf,'xl/worksheets/sheet1.xml');
  if(!sheet)throw Error('Excel файлын эхний хуудсыг олсонгүй. Загвар XLSX файлыг ашиглана уу.');
  const shared=zipEntry(buf,'xl/sharedStrings.xml')||'';
  const ss=[...shared.matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)].map(m=>xmlTexts(m[1]));
  const rows=[];
  for(const row of sheet.matchAll(/<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g)){
    const cells=[];
    for(const c of row[1].matchAll(/<(?:\w+:)?c\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?c>/g)){
      const ref=/\br="([A-Z]+)\d+"/.exec(c[1]);if(!ref)continue;
      let col=0;for(const ch of ref[1])col=col*26+ch.charCodeAt(0)-64;col--;
      if(col>30)continue;
      const type=/\bt="([^"]+)"/.exec(c[1])?.[1]||'';
      const v=/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(c[2])?.[1]||'';
      cells[col]=type==='s'?ss[Number(v)]||'':type==='inlineStr'?xmlTexts(c[2]):xmlUnescape(v);
    }
    if(cells.some(v=>v!==undefined&&String(v).trim()))rows.push(cells.map(v=>v===undefined?'':String(v)));
    if(rows.length>120)throw Error('Нэг удаад дээд тал нь 100 асуулт импортлоно.');
  }
  return rows;
}
function delimitedRows(data){
  data=String(data).replace(/^\ufeff/,'');
  const first=data.split(/\r?\n/,1)[0];const separator=first.includes('\t')?'\t':first.includes(';')&&!first.includes(',')?';':',';
  let rows=[],row=[],field='',quoted=false;
  for(let i=0;i<data.length;i++){
    const ch=data[i];
    if(ch==='"'){
      if(quoted&&data[i+1]==='"'){field+='"';i++}else quoted=!quoted;
    }else if(ch===separator&&!quoted){row.push(field);field='';}
    else if((ch==='\r'||ch==='\n')&&!quoted){if(ch==='\r'&&data[i+1]==='\n')i++;row.push(field);if(row.some(x=>x.trim()))rows.push(row);row=[];field='';}
    else field+=ch;
  }
  if(quoted)throw Error('CSV файлд хаагдаагүй хашилт байна.');
  row.push(field);if(row.some(x=>x.trim()))rows.push(row);
  if(rows.length>120)throw Error('Нэг удаад дээд тал нь 100 асуулт импортлоно.');
  return rows;
}
const keys={
  'бүлэг':'category','сэдэв':'category','category':'category','subject':'category',
  'асуулт':'question','асуултын текст':'question','question':'question','question text':'question',
  'a':'a','a сонголт':'a','option a':'a','сонголт a':'a',
  'b':'b','b сонголт':'b','option b':'b','сонголт b':'b',
  'c':'c','c сонголт':'c','option c':'c','сонголт c':'c',
  'd':'d','d сонголт':'d','option d':'d','сонголт d':'d',
  'e':'e','e сонголт':'e','option e':'e','сонголт e':'e',
  'төрөл':'type','type':'type','question type':'type',
  'блум':'bloomLevel','блумын түвшин':'bloomLevel','bloom':'bloomLevel','bloom level':'bloomLevel','танин мэдэхүйн түвшин':'bloomLevel',
  'хослолууд':'pairs','харгалзуулах':'pairs','pairs':'pairs',
  'зөв бичвэр':'accepted','нөхөх хариу':'accepted','accepted':'accepted',
  'зөв хариулт':'correct','зөв хариу':'correct','зөв':'correct','correct':'correct','answer':'correct',
  'оноо':'points','points':'points','score':'points',
  'тайлбар':'explanation','explanation':'explanation','why':'explanation',
  'эх сурвалж':'sourceRef','source':'sourceRef','source ref':'sourceRef','хуудас':'sourceRef',
  'хяналт':'reviewStatus','хяналтын төлөв':'reviewStatus','review status':'reviewStatus',
  '№':'number','#':'number','number':'number'
};
const bloomLabels={'санах':'remember','ойлгох':'understand','хэрэглэх':'apply','задлан шинжлэх':'analyze','үнэлэх':'evaluate','бүтээх':'create','remember':'remember','understand':'understand','apply':'apply','analyze':'analyze','evaluate':'evaluate','create':'create'};
function bloomName(value){const label=String(value||'').trim().toLocaleLowerCase('mn-MN');return !label?'unclassified':(bloomLabels[label]||'invalid');}
function categoryName(value){const v=String(value||'Нийгэм').trim();return CATEGORIES.find(x=>x.toLocaleLowerCase('mn-MN')===v.toLocaleLowerCase('mn-MN'))||v}
function answerNumber(value){const v=String(value||'').trim().toUpperCase();return {'A':0,'B':1,'C':2,'D':3,'E':4,'А':0,'Б':1,'В':2,'Г':3,'Д':4,'1':0,'2':1,'3':2,'4':3,'5':4}[v]??-1}
function validateQuestion(q,line){
  const errors=[];
  if(!CATEGORIES.includes(q.category))errors.push('бүлэг буруу');
  if(!['unclassified','remember','understand','apply','analyze','evaluate','create'].includes(q.bloomLevel||'unclassified'))errors.push('Блумын түвшин буруу');
  if(q.question.length<5||q.question.length>1000)errors.push('асуулт 5–1000 тэмдэгт');
  if(!Number.isInteger(q.points)||q.points<1||q.points>20)errors.push('оноо 1–20');
  if(q.explanation.length>1000)errors.push('тайлбар 1000 тэмдэгтээс хэтэрсэн');
  if(q.sourceRef?.length>250)errors.push('эх сурвалж 250 тэмдэгтээс хэтэрсэн');
  if(q.type==='matching'){
    if(!Array.isArray(q.pairs)||q.pairs.length<2||q.pairs.length>8||q.pairs.some(p=>!p.left||!p.right||p.left.length>250||p.right.length>250))errors.push('2–8 харгалзуулах хослол шаардлагатай');
  }else if(q.type==='fill'){
    if(!q.accepted?.length||q.accepted.length>8||q.accepted.some(x=>x.length>160))errors.push('нөхөх зөв хариулт дутуу');
  }else{
    if(![4,5].includes(q.options.length)||q.options.some(o=>!o||o.length>250))errors.push('A–D эсвэл A–E сонголт дутуу');
    if(new Set(q.options.map(o=>o.toLocaleLowerCase('mn-MN'))).size!==q.options.length)errors.push('сонголт давхардаж болохгүй');
    if(q.correct<0||q.correct>=q.options.length)errors.push('зөв хариултын үсэг буруу');
  }
  return errors.length?`${line}: ${errors.join('; ')}`:null;
}
function tableQuestions(rows){
  if(!rows.length)throw Error('Файлд асуулт олдсонгүй.');
  const normalized=rows[0].map(v=>String(v||'').trim().toLocaleLowerCase('mn-MN'));
  const headerKeys=normalized.map(x=>keys[x]||null);
  const header=headerKeys.includes('question')&&['a','pairs','accepted'].some(k=>headerKeys.includes(k));
  const columns=header?Object.fromEntries(headerKeys.map((key,i)=>[key,i]).filter(([key])=>key)):{category:0,question:1,a:2,b:3,c:4,d:5,correct:6,points:7,explanation:8};
  const start=header?1:0,items=[],errors=[];
  for(let i=start;i<rows.length;i++){
    const r=rows[i];if(!r.some(x=>String(x||'').trim()))continue;
    const val=key=>columns[key]===undefined?'':String(r[columns[key]]||'').trim();
    const rawType=val('type').toLocaleLowerCase('mn-MN');
    const type=['matching','харгалзуулах'].includes(rawType)?'matching':['fill','нөхөх','нөхөж бичих'].includes(rawType)?'fill':'single';
    const review=val('reviewStatus').toLocaleLowerCase('mn-MN');
    const reviewStatus={'баталгаажсан':'approved','approved':'approved','засвар шаардлагатай':'needs-fix','needs-fix':'needs-fix','хянаагүй':'pending','pending':'pending'}[review]||'pending';
    const q={type,category:categoryName(val('category')||'Нийгэм'),question:val('question'),points:val('points')===''?1:Number(val('points')),explanation:val('explanation'),bloomLevel:bloomName(val('bloomLevel')),sourceRef:val('sourceRef'),reviewStatus};
    if(type==='single'){
      q.options=['a','b','c','d'].map(val);if(val('e'))q.options.push(val('e'));
      q.correct=answerNumber(val('correct'));
    }else if(type==='matching'){
      q.pairs=val('pairs').split(/\s*\|\s*/).filter(Boolean).map(part=>{
        const idx=part.indexOf('=');return idx<0?{left:'',right:''}:{left:part.slice(0,idx).trim(),right:part.slice(idx+1).trim()};
      });
    }else q.accepted=val('accepted').split(/\s*\|\s*/).map(x=>x.trim()).filter(Boolean);
    const error=validateQuestion(q,`${i+1}-р мөр`);if(error)errors.push(error);else items.push(q);
  }
  return {questions:items,errors,rows:rows.length-start,format:'table'};
}
// Text is deliberately inspected rather than auto-corrected: absent/ambiguous answer keys are errors.
function normalizeDocumentText(value){
  return String(value||'').replace(/\u00a0|\u202f/g,' ').replace(/[\u200b\u00ad]/g,'')
    .replace(/\r\n?/g,'\n').replace(/\f/g,'\n').replace(/[\u2013\u2014]/g,'-');
}
// Word auto-numbered paragraphs often do not carry their visible numbers in document.xml.
// A question immediately followed by option A is treated as a new question; no answer is invented.
function splitInlineChoiceLine(line){
  const matches=[...String(line).matchAll(/(?:^|\s+|\|\s*)([A-EАБВГД])\s*[.)]\s+(?=\S)/gi)];
  if(matches.length<2)return [line];
  const first=matches[0].index;
  const out=[];
  const start=line.slice(0,first).trim();if(start)out.push(start);
  for(let i=0;i<matches.length;i++){
    const m=matches[i],next=matches[i+1];
    const body=line.slice(m.index+m[0].length,next?next.index:line.length).trim();
    out.push(m[1]+'. '+body);
  }
  return out;
}
function inferWordQuestionNumbers(lines){
  const out=[];let nextNumber=1;
  const numbered=/^(?:(?:Асуулт|Question)\s*(?:№|#)?\s*)?(?:№\s*)?(\d{1,3})\s*(?:[.):]|-р\s*(?:асуулт|даалгавар)?\s*[:.)-]?)\s*(.+)$/i;
  const choiceA=/^[AА]\s*[.)]\s+\S/i;
  const meta=/^(?:Зөв|Хариу|Correct|Оноо|Points|Бүлэг|Сэдэв|Category|Тайлбар|Explanation)\s*[:：=-]/i;
  const choice=/^[A-EАБВГД]\s*[.)]\s+\S/i;
  for(let i=0;i<lines.length;i++){
    let line=lines[i];const q=numbered.exec(line);
    if(q){nextNumber=Math.max(nextNumber,Number(q[1])+1);out.push(line);continue;}
    if(!choice.test(line)&&!meta.test(line)&&choiceA.test(lines[i+1]||'')&&line.length>6){
      // An unlabeled question followed by A/B/C/D selections is typical in Word's automatic numbered lists.
      line=`${nextNumber++}. ${line}`;
    }
    out.push(line);
  }
  return out;
}
function blockQuestions(text){
  const source=normalizeDocumentText(text);
  if(source.length>2_000_000)throw Error('Баримтын текст хэт урт байна. 100 асуулттай хэсгээр салгана уу.');
  const lines=source.split('\n').map(x=>x.trim()).filter(Boolean);
  const answerKeys=new Map();
  const main=[];let inKey=false;
  for(const line of lines){
    const heading=/^(?:зөв\s+)?хариулт(?:ын|ууд|уудын)?\s*(?:түлхүүр|жагсаалт)?\s*[:：]?\s*(.*)$/i.exec(line)
      ||/^answer\s*key\s*[:：]?\s*(.*)$/i.exec(line);
    // A bare "Хариу: B" is not an answer-key heading; it belongs to the current question.
    if(heading && !/^(?:[A-EАБВГД]|[1-5])$/i.test((heading[1]||'').trim())){
      inKey=true;
      if(heading[1]?.trim())readKeyPairs(heading[1],answerKeys);
      continue;
    }
    if(inKey){
      // A separate answer key: "1-A 2-B", "1. A, 2. B" or one pair per line.
      if(readKeyPairs(line,answerKeys))continue;
      if(/^(?:нийт|төгсөв|тайлбар|онооны\s+хуваарилалт)/i.test(line))continue;
      // Lines following a key section are not treated as new questions.
      continue;
    }
    // PDF and Word documents sometimes place A/B/C/D choices side by side.
    const separated=line.replace(/\s{3,}(?=[A-EАБВГД][.)]\s*\S)/gi,'\n');
    for(const part of separated.split('\n'))main.push(...splitInlineChoiceLine(part));
  }
  const blocks=[];let cur=null;
  for(const line of inferWordQuestionNumbers(main)){
    const q=/^(?:(?:Асуулт|Question)\s*(?:№|#)?\s*)?(?:№\s*)?(\d{1,3})\s*(?:[.):]|-р\s*(?:асуулт|даалгавар)?\s*[:.)-]?)\s*(.+)$/i.exec(line);
    if(q){
      if(cur)blocks.push(cur);
      cur={number:Number(q[1]),question:q[2],options:['','','','',''],category:'Нийгэм',correct:-1,points:1,explanation:'',lastPart:'question'};
      continue;
    }
    if(!cur)continue;
    const option=/^([A-EАБВГД])\s*[.)]\s*(.+)$/i.exec(line);
    if(option){const n=answerNumber(option[1]);if(n>=0){cur.options[n]=option[2];cur.lastPart=n;}continue}
    const correct=/^(?:Зөв(?:\s+хариу(?:лт)?)?|Хариу|Correct)\s*[:：=-]\s*([A-EАБВГД1-5])\s*$/i.exec(line);
    if(correct){cur.correct=answerNumber(correct[1]);cur.lastPart=null;continue}
    const score=/^(?:Оноо|Points)\s*[:：=-]\s*(\d+)\s*$/i.exec(line);
    if(score){cur.points=Number(score[1]);cur.lastPart=null;continue}
    const category=/^(?:Бүлэг|Сэдэв|Category)\s*[:：=-]\s*(.+)$/i.exec(line);
    if(category){cur.category=categoryName(category[1]);cur.lastPart=null;continue}
    const explanation=/^(?:Тайлбар|Explanation)\s*[:：=-]\s*(.*)$/i.exec(line);
    if(explanation){cur.explanation=explanation[1];cur.lastPart='explanation';continue}
    if(cur.lastPart==='explanation')cur.explanation+=' '+line;
    else if(Number.isInteger(cur.lastPart))cur.options[cur.lastPart]+=' '+line;
    else cur.question+=' '+line;
  }
  if(cur)blocks.push(cur);
  if(!blocks.length)throw Error('Тестийн асуултын бүтэц танигдсангүй. Асуултын дараа A., B., C., D. сонголт, зөв хариултын түлхүүр байгаа эсэхийг шалгана уу. Сканнердсан PDF бол OCR шаардлагатай.');
  if(blocks.length>100)throw Error('Нэг удаад 100-аас олон асуулт оруулахгүй.');
  const questions=[],errors=[];
  blocks.forEach((q,i)=>{
    if(q.correct<0 && answerKeys.has(q.number))q.correct=answerKeys.get(q.number);
    if(!q.options[4])q.options.pop();
    const error=validateQuestion(q,`${q.number}-р асуулт`);
    if(error)errors.push(error);
    else questions.push({type:'single',category:q.category,question:q.question,options:q.options,correct:q.correct,points:q.points,explanation:q.explanation});
  });
  return {questions,errors,rows:blocks.length,format:'text'};
}
function readKeyPairs(line,into){
  const t=String(line).trim();
  // Do not accidentally recognize arbitrary prose as key pairs.
  const pattern=/(\d{1,3})\s*[.):=\-]?\s*([A-EАБВГД])(?=\s|[,;]|$)/gi;
  const matches=[...t.matchAll(pattern)];
  if(!matches.length)return false;
  const leftover=t.replace(pattern,'').replace(/[\s,;|]+/g,'');
  if(leftover)return false;
  for(const [,number,letter] of matches){const index=answerNumber(letter);if(index>=0)into.set(Number(number),index);}
  return true;
}
// DOCX contains XML in a ZIP archive. We extract visible paragraph text without
// executing macros or relying on external npm dependencies.
function docxText(bytes){
  if(!Buffer.isBuffer(bytes)||!bytes.subarray(0,4).equals(Buffer.from([0x50,0x4b,0x03,0x04])))
    throw Error('Энэ файл жинхэнэ DOCX биш байна. Word дээр Save As → .docx сонгоно уу.');
  const xml=zipEntry(bytes,'word/document.xml',{maxInput:MAX_DOCUMENT,maxOutput:MAX_DOCUMENT_XML});
  if(!xml)throw Error('DOCX файлын word/document.xml олдсонгүй. Файлаа дахин хадгална уу.');
  const paragraphs=[];
  for(const m of xml.matchAll(/<w:p(?=[\s>])[^>]*>([\s\S]*?)<\/w:p>/g)){
    const visible=m[1].replace(/<w:del\b[\s\S]*?<\/w:del>/g,'')
      .replace(/<w:tab\s*\/>/g,'   ').replace(/<w:br\b[^>]*\/>/g,'\n');
    const content=xmlTexts(visible).trim();
    if(content)paragraphs.push(content);
  }
  if(!paragraphs.length)throw Error('Word файлаас уншигдах текст олдсонгүй. Зураг эсвэл хуучин .doc байж болно.');
  return paragraphs.join('\n');
}
// Poppler is supplied as a Railpack runtime system package on Railway.
// No shell invocation, no disk storage, and capped input/output/time limits.
function popplerOutput(command,args,bytes,timeout=15000,maxBuffer=2_500_000){
  return new Promise((resolve,reject)=>{
    const child=execFile(command,args,{timeout,maxBuffer,encoding:'utf8',windowsHide:true},(err,stdout)=>{
      if(err){
        if(err.code==='ENOENT')return reject(Error('Сервер PDF унших хэрэгсэлгүй байна (poppler-utils). Railway → Deployments → Build Logs дээр суусан эсэхийг шалгана уу; v8.1 ZIP-ийг дахин байршуулна уу.'));
        return reject(Error('PDF уншихад алдаа гарлаа. PDF нууц үгтэй, гэмтсэн эсвэл хэт төвөгтэй байж болно.'));
      }
      resolve(String(stdout||''));
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(bytes);
  });
}
async function pdfToText(bytes){
  if(!Buffer.isBuffer(bytes)||bytes.subarray(0,5).toString('ascii')!=='%PDF-')throw Error('Сонгосон файл PDF биш байна.');
  const info=await popplerOutput('pdfinfo',['-'],bytes,8000,100_000);
  const count=Number(/^Pages:\s*(\d+)\s*$/m.exec(info)?.[1]);
  if(!Number.isInteger(count)||count<1)throw Error('PDF-ийн хуудасны тоог уншиж чадсангүй.');
  if(count>MAX_PDF_PAGES)throw Error(`PDF нь ${count} хуудастай байна. Нэг удаад ${MAX_PDF_PAGES} хүртэл хуудас импортлоно.`);
  const raw=await popplerOutput('pdftotext',['-layout','-nopgbrk','-enc','UTF-8','-','-'],bytes,18000);
  const result=normalizeDocumentText(raw);
  if(result.replace(/\s/g,'').length<30)
    throw Error('PDF-ээс текст олдсонгүй. Энэ нь сканнердсан PDF бол OCR хийж хайлттай PDF болгоод оруулна уу.');
  return result;
}
async function parseDocumentImport(bytes,format){
  if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>MAX_DOCUMENT)
    throw Error('PDF/Word файл хоосон эсвэл 8 MB-аас том байна.');
  if(format==='docx')return {...blockQuestions(docxText(bytes)),source:'docx'};
  if(format==='pdf')return {...blockQuestions(await pdfToText(bytes)),source:'pdf'};
  throw Error('PDF эсвэл DOCX файл сонгоно уу. Хуучин .doc файлыг Word дээр .docx болгоно.');
}
function parseQuizImport(bytes,format){
  if(!Buffer.isBuffer(bytes)||bytes.length>MAX_INPUT)throw Error('2 MB-аас бага файл сонгоно уу.');
  if(format==='xlsx')return tableQuestions(excelRows(bytes));
  if(format==='csv'||format==='tsv')return tableQuestions(delimitedRows(bytes.toString('utf8')));
  if(format==='txt'){
    const text=bytes.toString('utf8');
    if(text.includes('\t'))return tableQuestions(delimitedRows(text));
    return blockQuestions(text);
  }
  throw Error('Зөвхөн XLSX, CSV, TSV эсвэл TXT файл дэмжинэ.');
}
module.exports={parseQuizImport,parseDocumentImport,docxText,pdfToText,delimitedRows,blockQuestions,tableQuestions,excelRows};
