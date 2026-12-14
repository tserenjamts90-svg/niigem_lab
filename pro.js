'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {decodeImage}=require('./picture-admin');
const re=/^[a-f0-9-]{36}\.(png|jpg|webp)$/;
const mime={png:'image/png',jpg:'image/jpeg',webp:'image/webp'};
const bad=(message,status=400)=>{throw {message,status}};
function createPro({dataDir,loadDB,saveDB,userFor,json,readBinary,bodyJSON,throttle,allowed}){
 const dir=path.join(dataDir,'uploads','exam-images');
 const admin=u=>['admin','assistant_admin'].includes(u?.role);
 const fileExists=id=>typeof id==='string'&&re.test(id)&&fs.existsSync(path.join(dir,id));
 function imageRef(id){if(!fileExists(id))bad('Шалгалтын зураг олдсонгүй.');return id}
 async function handle(req,res,p){
  let db=loadDB(),u=userFor(req,db);const method=req.method;
  if(p==='/api/pro/timeline'&&method==='GET')return json(res,200,{sets:(db.timelineSets||[]).filter(x=>x.published)});
  const ti=p.match(/^\/api\/pro\/timeline-image\/([^/]+)$/);
  if(ti&&method==='GET'){if(!fileExists(ti[1])||!(db.timelineSets||[]).some(set=>set.published&&set.items.some(i=>i[3]===ti[1])))return json(res,404,{error:'Зураг олдсонгүй.'});res.writeHead(200,{'Content-Type':mime[ti[1].split('.').pop()],'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; sandbox"});fs.createReadStream(path.join(dir,ti[1])).on('error',()=>res.destroy()).pipe(res);return;}

  if(!u)return json(res,401,{error:'Нэвтэрнэ үү.'});
  const match=p.match(/^\/api\/pro\/image\/([^/]+)$/);
  if(match&&method==='GET'){
   if(!allowed(u,'test'))return json(res,403,{error:'Тестийн эрх шаардлагатай.'});
   if(!fileExists(match[1]))return json(res,404,{error:'Зураг олдсонгүй.'});
   const ext=match[1].split('.').pop();res.writeHead(200,{'Content-Type':mime[ext],'X-Content-Type-Options':'nosniff','Cache-Control':'private, no-store','Content-Security-Policy':"default-src 'none'; sandbox"});fs.createReadStream(path.join(dir,match[1])).on('error',()=>res.destroy()).pipe(res);return;
  }
  if(!admin(u))return json(res,403,{error:'Админы эрх шаардлагатай.'});
  if(method!=='GET'&&!throttle(req,'pro-write',80,60000))return json(res,429,{error:'Хэт олон хүсэлт.'});
  if(p==='/api/pro/images'&&method==='GET')return json(res,200,{images:(db.examImages||[]).filter(x=>fileExists(x.id)&& (u.role==='admin'||x.subject==='history'))});
  if(p==='/api/pro/images'&&method==='POST'){
   let b;try{b=JSON.parse((await readBinary(req,7*1024*1024)).toString('utf8'))}catch(e){if(e.status)throw e;bad('JSON буруу.');}
   db=loadDB();u=userFor(req,db);if(!admin(u))bad('Админы эрх шаардлагатай.',403);
   if(!['history','social'].includes(b.subject)||u.role==='assistant_admin'&&b.subject!=='history')bad('Хичээлийн эрх тохирохгүй.',403);
   const title=String(b.title||'').trim().slice(0,150);if(!title)bad('Зургийн тайлбар шаардлагатай.');
   const {b:bytes,ext}=decodeImage(b.imageData),digest=crypto.createHash('sha256').update(bytes).digest('hex');
   const found=(db.examImages||[]).find(x=>x.digest===digest&&x.subject===b.subject&&fileExists(x.id));if(found)return json(res,200,{image:found});
   const id=crypto.randomUUID()+'.'+ext;fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(path.join(dir,id),bytes,{flag:'wx',mode:0o600});
   const image={id,title,subject:b.subject,digest,credit:String(b.credit||'').trim().slice(0,300)};db.examImages=[...(db.examImages||[]),image];try{saveDB(db)}catch(e){fs.unlinkSync(path.join(dir,id));throw e}return json(res,201,{image});
  }
  if(p==='/api/pro/timeline/admin'&&method==='GET')return json(res,200,{sets:db.timelineSets||[]});
  if(p==='/api/pro/timeline/admin'&&method==='POST'){
   const b=await bodyJSON(req);db=loadDB();u=userFor(req,db);if(!admin(u))bad('Админы эрх шаардлагатай.',403);
   const title=typeof b.title==='string'?b.title.trim():'';if(!title||title.length>120||typeof b.published!=='boolean'||!Array.isArray(b.items)||b.items.length<4||b.items.length>12)bad('Гарчиг, нийтлэх төлөв, 4–12 үйл явдал шаардлагатай.');
   const validYear=y=>Number.isInteger(y)&&y>=-10000&&y<=2100&&y!==0;
   const items=b.items.map(x=>{if(!Array.isArray(x)||!validYear(x[0])||typeof x[1]!=='string'||!x[1].trim()||x[1].length>250)bad('Он (МЭӨ -10000–МЭ 2100, 0 байхгүй), үйл явдлыг шалгана уу.');const end=x[2]??null,img=x[3]||null;if(end!==null&&(!validYear(end)||end<x[0]))bad('Дуусах он буруу.');if(img&&(!fileExists(img)||!(db.examImages||[]).some(i=>i.id===img&&i.subject==='history')))bad('Түүхийн зургийн сангаас сонгоно уу.');return end!==null||img?[x[0],x[1].trim(),end,img]:[x[0],x[1].trim()] }).sort((a,b)=>a[0]-b[0]);
   if(new Set(items.map(x=>x[1].toLowerCase())).size!==items.length)bad('Үйл явдлын нэр давхардахгүй.');
   const sets=db.timelineSets||[],old=b.id?sets.find(x=>x.id===b.id):null;if(b.id&&!old)bad('Дасгал олдсонгүй.',404);
   const set={id:old?.id||crypto.randomUUID(),title,items,published:b.published};db.timelineSets=[...sets.filter(x=>x.id!==set.id),set];saveDB(db);return json(res,200,{set});
  }
  return json(res,404,{error:'Хүсэлт олдсонгүй.'});
 }
 return {handle,imageRef};
}
module.exports={createPro};
