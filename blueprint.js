'use strict';
const path=require('node:path');
const fs=require('node:fs');
const plan=require('./public/blueprint-plan');
const seed=require('./blueprint-xi/bank.json');
const {makeWord,liveContent}=require('./blueprint-word');
const titleXI='Нийгэм судлал XI · ТТШ II · А хувилбар';
const preset=[];
for(const q of seed.items){
  const prev=preset.at(-1);
  if(prev && prev.topic===q.topic && prev.bloom===q.bloom) prev.count++;
  else preset.push({topic:q.topic,bloom:q.bloom,type:'',count:1,points:q.points});
}
const seedDir=path.join(__dirname,'blueprint-xi');
const bad=(status,message)=>{throw {status,message}};
function bankFor(db,user){
  const bank=[];
  if(user.role==='admin') for (const q of seed.items) bank.push({...q,subject:'social',grade:'11',origin:'XI · ТТШ II',version:'1'});
  for(const quiz of db.quizzes||[]){
    if(!quiz.published || user.role==='assistant_admin' && quiz.subject!=='history')continue;
    for(const [i,q] of quiz.questions.entries()){
      bank.push({...q,id:quiz.id+':'+i,origin:quiz.title,grade:quiz.grade||'all',subject:quiz.subject||'social',
        topic:q.topic||q.category,bloom:q.bloomLevel||'unclassified',type:q.type||'single',version:String(quiz.revision||1)});
    }
  }
  return bank;
}
function metadata(q){
  return {id:q.id,question:q.question,topic:q.topic,category:q.category,bloom:q.bloom,type:q.type,points:q.points,
    grade:q.grade,subject:q.subject,origin:q.origin,version:q.version};
}
function runExport(db,user,b,dataDir){
  if(!b || !['student','key'].includes(b.kind) || typeof b.title!=='string' || !b.title.trim() || b.title.length>120 ||
    !['social','history'].includes(b.subject) || !['all','6','7','8','9','10','11','12'].includes(b.grade) ||
    !plan.validRows(b.rows) || !Array.isArray(b.groups) || b.groups.length!==b.rows.length ||
    !Number.isInteger(b.targetCount) || !Number.isInteger(b.targetPoints)) bad(400,'Блюпринтийн тохиргоог шалгана уу.');
  const byId=new Map(bankFor(db,user).map(q=>[q.id,q])),used=new Set(),items=[];
  for(const [i,r] of b.rows.entries()){
    const group=b.groups[i];
    if(!Array.isArray(group)||group.length!==r.count)bad(400,'Дутуу мөрийг гүйцээнэ үү.');
    for(const ref of group){
      const q=byId.get(ref?.id);
      if(!q || q.version!==ref.version)bad(409,'Асуултын сан өөрчлөгджээ. Хуудсаа шинэчилж дахин бүрдүүлнэ үү.');
      if(q.subject!==b.subject || b.grade!=='all' && q.grade!==b.grade || !plan.matches(q,r) || used.has(plan.identity(q)))bad(400,'Сонголт блюпринттэй зөрсөн эсвэл асуулт давхардсан байна.');
      used.add(plan.identity(q));items.push(q);
    }
  }
  if(items.length!==b.targetCount || items.reduce((sum,q)=>sum+q.points,0)!==b.targetPoints)bad(400,'Төлөвлөсөн даалгаврын тоо, оноо таарахгүй байна.');
  if(b.title===titleXI && items.length===35 && items.every((q,i)=>q.id==='xi-'+(i+1)))
    return fs.readFileSync(path.join(seedDir,b.kind+'.docx'));
  return makeWord({title:b.title.trim(),items,kind:b.kind,sources:seed.sources,seedDir,dataDir});
}
function parseRows(input){
  const {excelRows,delimitedRows}=require('./quiz-import');
  if(!input || !['xlsx','csv'].includes(input.format) || typeof input.data!=='string')bad(400,'Excel эсвэл CSV файл сонгоно уу.');
  try{
    const grid=input.format==='xlsx'?excelRows(Buffer.from(input.data,'base64')):delimitedRows(input.data);
    const headers=['Сэдэв','Блум','Төрөл','Тоо','Оноо'];
    if(headers.some((h,i)=>grid[0]?.[i]?.trim()!==h))throw Error('Эхний таван багана: '+headers.join(', '));
    function lookup(dict,cell){
      const value=String(cell||'').trim();
      if(!value || value==='Бүгд')return '';
      const key=Object.keys(dict).find(k=>dict[k]===value || k===value);
      if(!key)throw Error('Танигдаагүй утга: '+value);
      return key;
    }
    const rows=grid.slice(1).map(r=>({topic:(r[0]||'').trim(),bloom:lookup(plan.levels,r[1]),type:lookup(plan.types,r[2]),count:Number(r[3]),points:Number(r[4])}));
    if(!plan.validRows(rows))throw Error('Тоо ба нэг асуултын оноог шалгана уу. Нийт 1–100 даалгавар байна.');
    return rows;
  }catch(e){bad(400,e.message)}
}
function preview(db,user,ref){
  const q=bankFor(db,user).find(q=>q.id===ref?.id);
  if(!q || q.version!==ref.version)bad(409,'Асуултын сан өөрчлөгджээ. Хуудсаа шинэчилнэ үү.');
  const content=q.id.startsWith('xi-')?q:liveContent(q);
  const blocks=(q.sources||[]).flatMap(i=>seed.sources[i]).map(b=>b.asset
    ? {image:'data:image/png;base64,'+fs.readFileSync(path.join(seedDir,b.asset)).toString('base64')}:b);
  if(q.imageId)blocks.push({image:'/api/pro/image/'+q.imageId});
  return {blocks:[...blocks,...content.follow],answer:content.answer,explanation:q.explanation||''};
}
module.exports={preview,parseRows,bankFor,metadata,preset,titleXI,runExport};
