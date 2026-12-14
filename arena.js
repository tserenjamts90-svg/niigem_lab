'use strict';
// ARENA uses the existing login/access system. All deadlines, answers and scores are server-side.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const modes=Object.assign(Object.create(null),{eesh:'ЭЕШ Battle',olympiad:'Олимпиад Arena',history:'History Battle',weekly:'Weekly Challenge'});
const QRCode=require('./vendor/QRCode'),QRErrorCorrectLevel=require('./vendor/QRCode/QRErrorCorrectLevel');
const advanced=new Set(['analyze','evaluate','create']);
const weekMs=7*86400000,roomTTL=4*3600000;
const bad=(status,message)=>{throw {status,message}};
const clean=(s,n)=>typeof s==='string'?s.trim().slice(0,n):'';
const isSingle=q=>(q.type||'single')==='single'&&[4,5].includes(q.options?.length)&&Number.isInteger(q.correct)&&q.correct>=0&&q.correct<q.options.length;
const clone=x=>JSON.parse(JSON.stringify(x));
function shuffle(a){for(let i=a.length-1;i>0;i--){const j=crypto.randomInt(i+1);[a[i],a[j]]=[a[j],a[i]]}return a}
function snapshot(q){const order=shuffle(q.options.map((_,i)=>i));return {...(q.imageId?{imageId:q.imageId}:{}),question:q.question,category:q.category,options:order.map(i=>q.options[i]),correct:order.indexOf(q.correct),explanation:q.explanation||''}}
function periodStart(period,now){const d=new Date(now+8*3600000);d.setUTCHours(0,0,0,0);if(period==='week')d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+6)%7);else if(period==='month')d.setUTCDate(1);else if(period==='season'){d.setUTCDate(1);d.setUTCMonth(Math.floor(d.getUTCMonth()/3)*3)}else return 0;return +d-8*3600000}
function createArena({dataDir,loadDB,userFor,allowed,json,bodyJSON,throttle}){
 const file=path.join(dataDir,'arena.json');let store;
 try{store=JSON.parse(fs.readFileSync(file,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e;store={rooms:{},weekly:[],results:[],aliases:{}}}
 function save(){const tmp=file+'.tmp';fs.mkdirSync(dataDir,{recursive:true});fs.writeFileSync(tmp,JSON.stringify(store),{mode:0o600});fs.renameSync(tmp,file)}
 function alias(uid){return store.aliases[uid]||(store.aliases[uid]='Тоглогч '+crypto.randomBytes(5).toString('hex').toUpperCase())}
 function bank(db,mode,grade,admin=false){return (db.quizzes||[]).filter(q=>(admin||q.published===true)&&(q.subject||'social')===(mode==='history'?'history':'social')&&(mode!=='history'||grade==='all'||q.grade===grade||!q.grade||q.grade==='all')).map(q=>({...q,questions:q.questions.filter(x=>isSingle(x)&&(mode!=='olympiad'||q.difficulty==='advanced'||advanced.has(x.bloomLevel)||advanced.has(q.bloomLevel))&&(mode!=='weekly'||x.options.length===4))})).filter(q=>q.questions.length>0)}
 function weeklyActive(now){return store.weekly.find(w=>w.start<=now&&now<w.end)}
 function player(uid){return {uid,name:alias(uid),score:0,correct:0,answers:{}}}
 function publicRank(r){return Object.values(r.players).map(p=>{const a=r.phase==='question'?p.answers[r.index]:null;return {name:p.name,score:p.score-(a?.earned||0),correct:p.correct-Number((a?.earned||0)>0)}}).sort((a,b)=>b.score-a.score||b.correct-a.correct||a.name.localeCompare(b.name)).map((p,i)=>({...p,rank:i+1}))}
 function finish(r,now){r.phase='finished';r.finished=now;for(const p of Object.values(r.players)){
   if(!r.ranked)continue;
   const key=r.mode==='weekly'?'weekly:'+r.weeklyId:r.mode+':'+r.quizId+':'+r.revision;
   if(store.results.some(x=>x.uid===p.uid&&x.key===key))continue;
   store.results.push({uid:p.uid,key,mode:r.mode,score:p.score,correct:p.correct,total:r.questions.length,at:now});
 }}
 function advance(r,now){if(r.index+1>=r.questions.length){finish(r,now);return}r.index++;r.phase='question';r.started=now;r.deadline=now+r.seconds*1000}
 function sync(r,now){if(r.phase==='question'&&now>=r.deadline){r.phase='reveal';return true}return false}
 function state(r,uid,now){const p=r.players[uid],q=r.questions[r.index],answered=p?.answers[r.index];return {pin:r.pin,mode:r.mode,format:r.format,title:r.title,phase:r.phase,host:r.host===uid,playing:!!p,index:r.index+1,total:r.questions.length,seconds:r.seconds,remaining:r.phase==='question'?Math.max(0,r.deadline-now):0,playerCount:Object.keys(r.players).length,answeredCount:Object.values(r.players).filter(x=>x.answers[r.index]!==undefined).length,players:publicRank(r),myName:p?.name,myScore:(p?.score||0)-(r.phase==='question'?(answered?.earned||0):0),selected:answered?.choice??null,question:['question','reveal'].includes(r.phase)?{question:q.question,category:q.category,options:q.options,...(q.imageId?{image:'/api/pro/image/'+q.imageId}:{}),...(r.phase==='reveal'?{correct:q.correct,explanation:q.explanation}: {})}:null,earned:r.phase==='reveal'?(answered?.earned||0):null,ranked:r.ranked,...(r.phase==='reveal'&&p?{streak:(()=>{let n=0;for(let i=r.index;i>=0&&p.answers[i]?.earned>0;i--)n++;return n})()}: {})}}
 function getRoom(pin,uid){const r=store.rooms[pin];if(!r||r.created+roomTTL<Date.now())bad(404,'Өрөө олдсонгүй эсвэл хугацаа дууссан.');if(r.host!==uid&&!r.players[uid])bad(403,'Энэ өрөөнд нэгдээгүй байна.');return r}
 function trim(now){for(const [k,r] of Object.entries(store.rooms))if(r.created+roomTTL<now){if(r.ranked&&r.phase!=='finished')finish(r,now);delete store.rooms[k]}}
 function leaderboard(mode,period,uid,now){const start=periodStart(period,now),m=new Map();for(const a of store.results){if(a.at<start||(mode!=='all'&&a.mode!==mode))continue;let p=m.get(a.uid)||{uid:a.uid,name:alias(a.uid),score:0,correct:0,total:0,games:0};p.score+=a.score;p.correct+=a.correct;p.total+=a.total;p.games++;m.set(a.uid,p)}const all=[...m.values()].sort((a,b)=>b.score-a.score||b.correct-a.correct||a.name.localeCompare(b.name)).map((p,i)=>({...p,rank:i+1}));const pub=({uid,...p})=>p;const mine=all.find(p=>p.uid===uid);return {rows:all.slice(0,100).map(pub),mine:mine?pub(mine):null,xp:store.results.filter(x=>x.uid===uid).reduce((n,x)=>n+x.score,0)}}
 async function handle(req,res,pathname){
   const method=req.method,body=method==='GET'?{}:await bodyJSON(req),db=loadDB(),me=userFor(req,db),now=Date.now();
   if(!body||typeof body!=='object'||Array.isArray(body))bad(400,'JSON мэдээлэл буруу.');if(!me)bad(401,'Нэвтэрнэ үү.');if(!allowed(me,'test'))bad(403,'Тестийн эрх шаардлагатай.');
   const uid=me.id,query=new URL(req.url,'http://local').searchParams;
   if(method!=='GET'&&!throttle(req,'arena-write-'+uid,200,60000))bad(429,'Хэт олон хүсэлт. Түр азнана уу.');
   const send=x=>json(res,200,x),end=x=>{save();return send(x)};
   if(pathname==='/api/arena/qr'&&method==='GET'){const pin=query.get('pin');if(!/^\d{6}$/.test(pin||''))bad(400,'PIN буруу.');getRoom(pin,uid);const host=req.headers.host;if(!host||!/^[a-z0-9.:-]{1,180}$/i.test(host))bad(400,'Хаяг буруу.');const proto=req.headers['x-forwarded-proto']==='https'||req.socket.encrypted?'https':'http';const url=proto+'://'+host+'/arena.html?pin='+pin;const qr=new QRCode(-1,QRErrorCorrectLevel.M);qr.addData(url);qr.make();return send({matrix:qr.modules});}
   if(pathname==='/api/arena/catalog'&&method==='GET'){
     const mode=query.get('mode')||'eesh',grade=query.get('grade')||'all';if(!modes[mode])bad(400,'Горим буруу.');
     const w=weeklyActive(now);return send({role:me.role,canHost:['admin','assistant_admin','teacher'].includes(me.role),weekly:w?{title:w.title,start:w.start,end:w.end,questionCount:20}:null,quizzes:mode==='weekly'?[]:bank(db,mode,grade).map(q=>({id:q.id,title:q.title,grade:q.grade||'all',questionCount:q.questions.length,subject:q.subject||'social'}))});
   }
   if(pathname==='/api/arena/weekly'&&method==='GET'){
     if(me.role!=='admin')bad(403,'Үндсэн админы эрх шаардлагатай.');return send({weeks:store.weekly.map(({id,title,start,end})=>({id,title,start,end})),quizzes:bank(db,'weekly','all',true).filter(q=>q.questions.length===20).map(q=>({id:q.id,title:q.title}))});
   }
   if(pathname==='/api/arena/weekly'&&method==='POST'){
     if(me.role!=='admin')bad(403,'Үндсэн админы эрх шаардлагатай.');const q=bank(db,'weekly','all',true).find(q=>q.id===body.quizId);if(!q||q.questions.length!==20)bad(400,'4 сонголттой 20 асуулт бүхий сорил сонгоно уу.');
     const start=Number(body.start),endAt=Number(body.end);if(!Number.isFinite(start)||!Number.isFinite(endAt)||start<now-86400000||endAt<=Math.max(start,now)||endAt-start>weekMs*2)bad(400,'Нийтлэх хугацаа буруу (14 хоногоос ихгүй).');if(store.weekly.some(w=>start<w.end&&endAt>w.start))bad(409,'Өмнөх нийтлэлийн хугацаатай давхцаж байна.');
     const title=clean(body.title,120)||q.title;store.weekly.push({id:crypto.randomUUID(),title,start,end:endAt,questions:clone(q.questions)});return end({ok:true});
   }
   if(pathname==='/api/arena/leaderboard'&&method==='GET'){const mode=query.get('mode')||'all',period=query.get('period')||'week';if(!['all',...Object.keys(modes)].includes(mode)||!['week','month','season','all'].includes(period))bad(400,'Шүүлтүүр буруу.');return send(leaderboard(mode,period,uid,now))}
   if(pathname==='/api/arena/create'&&method==='POST'){
     trim(now);const {mode,format}=body;if(!modes[mode]||!['solo','duel','live'].includes(format))bad(400,'Горим буруу.');
     if(format==='live'&&!['admin','assistant_admin','teacher'].includes(me.role))bad(403,'Багшийн эрх шаардлагатай.');if(format==='live'&&me.role==='assistant_admin'&&mode!=='history')bad(403,'Түүхийн админ зөвхөн түүхийн тэмцээн удирдана.');
     if(mode==='weekly'&&format!=='solo')bad(400,'Weekly Challenge нь ганцаарчилсан горимтой.');
     if(Object.keys(store.rooms).length>=500||Object.values(store.rooms).filter(r=>r.host===uid&&!['finished','closed'].includes(r.phase)).length>=8)bad(429,'Идэвхтэй өрөө хэт олон.');
     let q,w,items;if(mode==='weekly'){w=weeklyActive(now);if(!w)bad(404,'Энэ долоо хоногийн сорил нийтлэгдээгүй.');items=w.questions}else{q=bank(db,mode,body.grade||'all').find(q=>q.id===body.quizId);if(!q)bad(404,'Тохирох нийтлэгдсэн сорил олдсонгүй.');items=q.questions;}
     const count=mode==='weekly'?20:Math.min(mode==='olympiad'?15:20,items.length);
     const seconds=format==='solo'?(mode==='olympiad'?90:45):Number(body.seconds|| (mode==='olympiad'?90:45));if(![20,30,45,60,90,120].includes(seconds))bad(400,'Хугацааны сонголт буруу.');
     let pin;do{pin=String(crypto.randomInt(100000,1000000))}while(store.rooms[pin]);
     // Fixed-duration solo attempts rank once per quiz revision; teacher-hosted games are practice.
     const r={pin,host:uid,mode,format,title:w?.title||q.title,quizId:q?.id,revision:q?.revision||1,weeklyId:w?.id,ranked:format==='solo'&&me.role==='student',created:now,phase:'lobby',index:-1,seconds,questions:shuffle(clone(items)).slice(0,count).map(snapshot),players:{}};
     if(format==='solo'){const key=mode==='weekly'?'weekly:'+w.id:mode+':'+q.id+':'+(q.revision||1);const previous=Object.values(store.rooms).find(x=>x.host===uid&&x.ranked&&x.mode===mode&&x.phase!=='finished'&&x.phase!=='closed'&&(mode==='weekly'?x.weeklyId===w.id:x.quizId===q.id&&x.revision===(q.revision||1)));if(previous){if(sync(previous,now))save();return send(state(previous,uid,now));}if(store.results.some(x=>x.uid===uid&&x.key===key))r.ranked=false;}if(format!=='live')r.players[uid]=player(uid);store.rooms[pin]=r;if(format==='solo')advance(r,now);return end(state(r,uid,now));
   }
   if(pathname==='/api/arena/join'&&method==='POST'){
     if(!throttle(req,'arena-join-'+uid,30,60000))bad(429,'PIN оролдлого хэт олон.');const pin=clean(body.pin,6);if(!/^\d{6}$/.test(pin))bad(400,'6 оронтой PIN оруулна уу.');const r=store.rooms[pin];if(!r||r.created+roomTTL<now)bad(404,'Өрөө олдсонгүй.');
     if(r.host===uid||r.players[uid]){if(sync(r,now))save();return send(state(r,uid,now))}if(r.phase!=='lobby'||r.format==='solo')bad(409,'Өрөө эхэлсэн эсвэл хаалттай.');if(Object.keys(r.players).length>=(r.format==='duel'?2:100))bad(409,'Өрөө дүүрсэн.');r.players[uid]=player(uid);return end(state(r,uid,now));
   }
   const match=pathname.match(/^\/api\/arena\/room\/(\d{6})(?:\/(start|answer|next|close))?$/);if(!match)bad(404,'ARENA хүсэлт олдсонгүй.');
   const r=getRoom(match[1],uid),action=match[2];if(sync(r,now))save();
   if(!action&&method==='GET')return send(state(r,uid,now));if(method!=='POST')bad(405,'Хүсэлтийн арга буруу.');
   if(action==='answer'){
     const p=r.players[uid],q=r.questions[r.index];if(!p)bad(403,'Тоглогч биш байна.');if(r.phase!=='question'||now>=r.deadline||body.index!==r.index+1)bad(409,'Асуултын хугацаа дууссан эсвэл солигдсон.');if(p.answers[r.index]!==undefined)bad(409,'Аль хэдийн хариулсан байна.');if(!Number.isInteger(body.choice)||body.choice<0||body.choice>=q.options.length)bad(400,'Сонголт буруу.');
     const correct=body.choice===q.correct,earned=correct?500+Math.floor(500*Math.max(0,r.deadline-now)/(r.seconds*1000)):0;p.answers[r.index]={choice:body.choice,earned};p.score+=earned;p.correct+=Number(correct);if(Object.values(r.players).every(p=>p.answers[r.index]!==undefined))r.phase='reveal';return end(state(r,uid,now));
   }
   if(r.host!==uid)bad(403,'Зөвхөн өрөө үүсгэгч удирдана.');
   if(action==='start'){if(r.phase!=='lobby'||Object.keys(r.players).length<(r.format==='duel'?2:1))bad(409,'Тоглогчид нэгдсэний дараа эхлүүлнэ.');advance(r,now)}
   else if(action==='next'){if(r.phase!=='reveal')bad(409,'Хариултын хугацаа дуусаагүй.');advance(r,now)}
   else if(action==='close'){if(r.ranked&&r.phase!=='finished')finish(r,now);else if(r.phase!=='finished')r.phase='closed'}
   else bad(404,'Үйлдэл олдсонгүй.');return end(state(r,uid,now));
 }
 return {handle};
}
module.exports={createArena,periodStart,snapshot};
