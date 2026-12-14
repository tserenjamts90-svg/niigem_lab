'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const MAX=5*1024*1024, TYPES={png:'image/png',jpg:'image/jpeg',webp:'image/webp'};
const groups=['mn','world','event','social'];
const bad=(message,status=400)=>{throw {status,message}};
const text=(v,max,required=true)=>{if(typeof v!=='string'||v.trim().length>max||(required&&!v.trim()))bad('Талбар хоосон эсвэл хэт урт байна.');return v.trim()};
function decodeImage(value){
 const m=typeof value==='string'&&value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);if(!m)bad('Зөвхөн PNG, JPG, WEBP зураг оруулна уу.');
 const b=Buffer.from(m[2],'base64');if(!b.length||b.length>MAX)bad('Зураг 5 MB хүртэл байна.',413);if(b.toString('base64')!==m[2])bad('Зургийн код буруу.');
 const ext=m[1]==='jpeg'?'jpg':m[1];const valid=ext==='png'?b.length>=33&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&b.toString('ascii',12,16)==='IHDR'&&b.readUInt32BE(16)>0&&b.readUInt32BE(20)>0:ext==='jpg'?b.length>=4&&b[0]===255&&b[1]===216&&b[2]===255&&b[b.length-2]===255&&b[b.length-1]===217:b.length>=20&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'&&['VP8 ','VP8L','VP8X'].includes(b.toString('ascii',12,16));if(!valid)bad('Зургийн файлын бүтэц буруу.');if(ext==='png'&&(b.readUInt32BE(16)>12000||b.readUInt32BE(20)>12000||b.readUInt32BE(16)*b.readUInt32BE(20)>40000000))bad('PNG зургийн хэмжээ хэт том.');return {b,ext};
}
function createPictureAdmin({dataDir,loadDB,saveDB,userFor,json,readBinary,throttle}){
 const dir=path.join(dataDir,'uploads','picture-quiz');const can=(u,q)=>u?.role==='admin'||(u?.role==='assistant_admin'&&(!q||q.group!=='social'));
 const list=db=>db.pictureQuestions||[];const view=q=>({id:q.id,group:q.group,question:q.question,options:q.options,answer:q.answer,explanation:q.explanation,kind:q.kind,credit:q.credit,license:q.license,source:q.source,hotspot:q.hotspot||null,image:'/api/pictures/image/'+q.imageFile});
 async function handle(req,res,p){
  let db=loadDB(),me=userFor(req,db);const method=req.method;
  if(p==='/api/pictures/catalog'&&method==='GET')return json(res,200,{questions:list(db).filter(q=>q.published).map(view)});
  const file=p.match(/^\/api\/pictures\/image\/([a-f0-9-]{36}\.(png|jpg|webp))$/);
  if(file&&method==='GET'){
   const q=list(db).find(x=>x.imageFile===file[1]);if(!q||(!q.published&&!can(me,q)))return json(res,404,{error:'Зураг олдсонгүй.'});
   const location=path.join(dir,file[1]);if(!fs.existsSync(location))return json(res,404,{error:'Зураг олдсонгүй.'});
   res.writeHead(200,{'Content-Type':TYPES[file[2]],'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; sandbox",'Content-Disposition':'inline'});fs.createReadStream(location).on('error',()=>res.destroy()).pipe(res);return;
  }
  if(!me)return json(res,401,{error:'Нэвтэрнэ үү.'});if(!can(me))return json(res,403,{error:'Админы эрх шаардлагатай.'});
  if(p==='/api/pictures/admin'&&method==='GET')return json(res,200,{questions:list(db).filter(q=>can(me,q)).map(q=>({...view(q),published:q.published})),canDelete:me.role==='admin',groups:me.role==='admin'?groups:groups.slice(0,3)});
  const id=p.match(/^\/api\/pictures\/admin\/([a-f0-9-]{36})$/)?.[1];
  if(!(p==='/api/pictures/admin'&&method==='POST')&&!(id&&['PATCH','DELETE'].includes(method)))return json(res,404,{error:'Хүсэлт олдсонгүй.'});
  if(!throttle(req,'picture-admin-write',100,60000))return json(res,429,{error:'Хэт олон хүсэлт.'});
  if(method==='DELETE'){
   if(me.role!=='admin')return json(res,403,{error:'Устгах эрх зөвхөн үндсэн админд бий.'});const old=list(db).find(q=>q.id===id);if(!old)return json(res,404,{error:'Асуулт олдсонгүй.'});db.pictureQuestions=list(db).filter(q=>q.id!==id);saveDB(db);try{fs.unlinkSync(path.join(dir,old.imageFile))}catch{}return json(res,200,{ok:true});
  }
  let input;try{input=JSON.parse((await readBinary(req,Math.ceil(MAX*4/3)+50000)).toString('utf8'))}catch(e){if(e.status)throw e;bad('JSON мэдээлэл буруу.');}if(!input||typeof input!=='object'||Array.isArray(input))bad('Мэдээлэл буруу.');
  db=loadDB();me=userFor(req,db);if(!can(me))return json(res,403,{error:'Админы эрх шаардлагатай.'});const old=id?list(db).find(q=>q.id===id):null;if(id&&!old)return json(res,404,{error:'Асуулт олдсонгүй.'});if(old&&!can(me,old))return json(res,403,{error:'Энэ асуултыг засах эрхгүй.'});
  const group=input.group;if(!groups.includes(group))bad('Ангилал сонгоно уу.');if(!can(me,{group}))return json(res,403,{error:'Түүхийн админ зөвхөн түүхийн зурагт сорил удирдана.'});
  if(!Array.isArray(input.options)||![4,5].includes(input.options.length))bad('4 эсвэл 5 сонголт шаардлагатай.');const options=input.options.map(x=>text(x,250));if(new Set(options.map(x=>x.toLowerCase())).size!==options.length)bad('Сонголт давхардсан.');if(!Number.isInteger(input.correct)||input.correct<0||input.correct>=options.length)bad('Зөв хариултыг сонгоно уу.');if(typeof input.published!=='boolean')bad('Нийтлэх төлөв буруу.');
  const source=text(input.source||'',1000,false);if(source){let u;try{u=new URL(source)}catch{bad('Эх сурвалжийн холбоос буруу.')}if(!['https:','http:'].includes(u.protocol))bad('Эх сурвалж HTTP/HTTPS холбоос байна.');}
  const q={id:old?.id||crypto.randomUUID(),group,question:text(input.question,1000),options,answer:options[input.correct],explanation:text(input.explanation,2500),kind:text(input.kind,100),credit:text(input.credit,300),license:text(input.license,300),source,published:input.published,imageFile:old?.imageFile,updatedAt:new Date().toISOString()};
  if(input.hotspot!=null){const h=input.hotspot;if(!h||!['x','y','radius'].every(k=>typeof h[k]==='number'&&Number.isFinite(h[k]))||h.x<0||h.x>100||h.y<0||h.y>100||h.radius<1||h.radius>30)bad('Цэгийн байрлал эсвэл радиус буруу.');q.hotspot={x:h.x,y:h.y,radius:h.radius};}else q.hotspot=null;
  let newFile;if(input.imageData){const {b,ext}=decodeImage(input.imageData);q.imageFile=crypto.randomUUID()+'.'+ext;fs.mkdirSync(dir,{recursive:true,mode:0o700});newFile=path.join(dir,q.imageFile);fs.writeFileSync(newFile,b,{flag:'wx',mode:0o600});}if(!q.imageFile)bad('Зураг оруулна уу.');
  db.pictureQuestions=[...list(db).filter(x=>x.id!==q.id),q];try{saveDB(db)}catch(e){if(newFile)try{fs.unlinkSync(newFile)}catch{}throw e}if(newFile&&old)try{fs.unlinkSync(path.join(dir,old.imageFile))}catch{}return json(res,method==='POST'?201:200,{question:{...view(q),published:q.published}});
 }
 return {handle};
}
module.exports={createPictureAdmin,decodeImage};
