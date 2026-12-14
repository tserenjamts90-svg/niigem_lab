'use strict';
// НийгэмLab - серверийн баталгаажуулалттай сургалтын демо (Node.js 20+, external npm packages unnecessary)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const questions = require('./questions');
const {parseQuizImport,parseDocumentImport} = require('./quiz-import');
const {filterResults, xlsxReport, printReport} = require('./reports');
const {config: offsiteConfig,backupOffsite}=require('./offsite-backup');
const economics=require('./economics');
const blueprint=require('./blueprint');
const PORT = Number(process.env.PORT || 3000);
const RAILWAY_MODE = Boolean(process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID);
// Railway requires listening on the interface exposed by the platform.
const HOST = process.env.HOST || (RAILWAY_MODE ? '0.0.0.0' : '127.0.0.1');
// A Railway volume mounted at /data is required so accounts and results survive deployments.
const DATA_DIR = process.env.NIIGEMLAB_DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
if (RAILWAY_MODE && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.NIIGEMLAB_DATA_DIR) {
  console.error('Railway volume холбогдоогүй байна. Service-д /data замтай Volume үүсгээд дахин асаана уу.');
  process.exit(1);
}
const PUB = path.join(__dirname, 'public');
// Cookies are random secrets, only SHA-256 token digests are persisted between restarts.
const SESSIONS_FILE=path.join(DATA_DIR,'sessions.json');
const hashedToken=token=>crypto.createHash('sha256').update(String(token)).digest('hex');
function loadSessions(){try{return new Map(Object.entries(JSON.parse(fs.readFileSync(SESSIONS_FILE,'utf8'))).filter(([,v])=>v?.expires>Date.now()))}catch{return new Map()}}
const sessions = loadSessions();
function persistSessions(){
  fs.mkdirSync(DATA_DIR,{recursive:true,mode:0o700});
  for(const [key,item] of sessions)if(item.expires<Date.now())sessions.delete(key);
  const temp=SESSIONS_FILE+'.tmp';fs.writeFileSync(temp,JSON.stringify(Object.fromEntries(sessions)),{mode:0o600});fs.renameSync(temp,SESSIONS_FILE);
}
const attempts = new Map();
function restoreAttempts(){const db=loadDB();for(const [id,a] of Object.entries(db.activeAttempts||{}))if(a.deadline+15000>=Date.now())attempts.set(id,a)}
function saveAttempt(id,a){const db=loadDB();db.activeAttempts=Object.fromEntries(Object.entries(db.activeAttempts||{}).filter(([,v])=>v.deadline+15000>=Date.now()));if(Object.keys(db.activeAttempts).length>=3000||Object.values(db.activeAttempts).filter(v=>v.userId===a.userId).length>=20)throw {status:429,message:'Идэвхтэй оролдлого хэт олон байна.'};db.activeAttempts[id]=a;saveDB(db);attempts.set(id,a)}
const demos = new Map();
const BLOOM_LEVELS=['remember','understand','apply','analyze','evaluate','create'];
const SERVER_BOOT=Date.now();
const operationErrors=[];
function recordOperationError(message){operationErrors.push({at:new Date().toISOString(),detail:String(message).slice(0,160)});if(operationErrors.length>60)operationErrors.shift()}

const BLOOM_ALLOWED=['unclassified',...BLOOM_LEVELS];
const requestLimits = new Map();
const VERIFY_EMAIL=process.env.NIIGEMLAB_VERIFY_EMAIL==='true';
const MAIL_READY=Boolean(process.env.NIIGEMLAB_MAIL_API_KEY&&process.env.NIIGEMLAB_FROM_EMAIL&&/^https:\/\//.test(process.env.NIIGEMLAB_PUBLIC_URL||''));
if(VERIFY_EMAIL && (!process.env.NIIGEMLAB_MAIL_API_KEY||!process.env.NIIGEMLAB_FROM_EMAIL||!/^https:\/\//.test(process.env.NIIGEMLAB_PUBLIC_URL||''))) {
  throw new Error('Имэйл баталгаажуулалт идэвхтэй: NIIGEMLAB_MAIL_API_KEY, NIIGEMLAB_FROM_EMAIL, HTTPS NIIGEMLAB_PUBLIC_URL шаардлагатай.');
}
function throttle(req, bucket, maximum, windowMs) {
  // Railway reverse proxy shares IP between visitors; include the supplied real client IP only when provided by Railway.
  const addr=String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'?').split(',')[0].slice(0,64);
  const key=bucket+':'+addr, now=Date.now();let record=requestLimits.get(key);
  if(!record||now-record.since>=windowMs)record={since:now,count:0};
  record.count++;requestLimits.set(key,record);
  if(requestLimits.size>4000)for(const [k,v] of requestLimits)if(now-v.since>24*3600000)requestLimits.delete(k);
  return record.count<=maximum;
}
async function sendVerificationEmail(email,code){
  const base=process.env.NIIGEMLAB_PUBLIC_URL.replace(/\/$/,'');
  const url=base+'/?verify='+encodeURIComponent(code);
  const response=await fetch('https://api.resend.com/emails',{
    method:'POST',headers:{Authorization:'Bearer '+process.env.NIIGEMLAB_MAIL_API_KEY,'Content-Type':'application/json'},
    body:JSON.stringify({from:process.env.NIIGEMLAB_FROM_EMAIL,to:[email],subject:'НийгэмLab — имэйлээ баталгаажуулаарай',
      text:'Имэйлээ баталгаажуулах холбоос (24 цаг хүчинтэй): '+url+'\nХэрэв та бүртгүүлээгүй бол үл тоомсорлоорой.'}),
    signal:AbortSignal.timeout(10000)
  });
  if(!response.ok)throw new Error('Баталгаажуулах имэйл илгээх үйлчилгээ алдаа буцаалаа.');
}

async function sendPasswordResetEmail(email,code){
  const link=process.env.NIIGEMLAB_PUBLIC_URL.replace(/\/$/,'')+'/?reset='+encodeURIComponent(code);
  const response=await fetch('https://api.resend.com/emails',{
    method:'POST',headers:{Authorization:'Bearer '+process.env.NIIGEMLAB_MAIL_API_KEY,'Content-Type':'application/json'},
    body:JSON.stringify({from:process.env.NIIGEMLAB_FROM_EMAIL,to:[email],subject:'НийгэмLab — Нууц үг сэргээх',
      text:'Нууц үг сэргээх холбоос (30 минут хүчинтэй): '+link+'\nХэрэв та хүсэлт илгээгээгүй бол үл тоомсорлоорой.'}),
    signal:AbortSignal.timeout(10000)
  });
  if(!response.ok)throw Error('Нууц үг сэргээх имэйл илгээж чадсангүй.');
}
const loginFailures = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const MAX_BODY = 512_000;
const MAX_UPLOAD = 12 * 1024 * 1024; // Нэг файл 12 MiB
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const FILE_TYPES = {
  '.pdf': {mime:'application/pdf',label:'PDF'},
  '.docx': {mime:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',label:'Word'},
  '.doc': {mime:'application/msword',label:'Word'},
  '.pptx': {mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation',label:'PowerPoint'},
  '.ppt': {mime:'application/vnd.ms-powerpoint',label:'PowerPoint'}
};
const PERM = {test: false, knowledge: false, manageStudents: false};
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/;
const validEmail = email => typeof email === 'string' && email.length <= 254 && EMAIL_RE.test(email);
const emailFor = user => user.email || (validEmail(user.username) ? user.username : null);

const seedKnowledge = () => [
  {id:crypto.randomUUID(), category:'Социологи', title:'Макро ба микро социологи', summary:'Нийгмийн үзэгдлийг хоёр түвшинд тайлбарлах нь', body:'Макро социологи нь нийгмийн бүтэц, институт, давхраажилт, өргөн хүрээний өөрчлөлтийг судалдаг.\nМикро социологи нь хүмүүсийн өдөр тутмын харилцаа, утга бүтээх үйл явц, жижиг бүлгийн харилцан үйлчлэлийг судалдаг.\nЖишээ: Боловсролын тэгш бус байдлыг улсын хэмжээнд судлах нь макро, ангид сурагчдын харилцааг судлах нь микро түвшний хандлага юм.'},
  {id:crypto.randomUUID(), category:'Улс төр', title:'Төрийн эрх мэдлийн хуваарилалт', summary:'Хууль тогтоох, гүйцэтгэх, шүүх эрх мэдэл', body:'Төрийн эрх мэдлийг хуваарилах зарчим нь эрх мэдлийг нэг байгууллага, нэг хүнд хэт төвлөрүүлэхээс сэргийлдэг.\nХууль тогтоох байгууллага хууль батлах, гүйцэтгэх байгууллага бодлого хэрэгжүүлэх, шүүх байгууллага хууль хэрэглэх маргааныг шийдвэрлэх чиг үүрэгтэй.\nЭдгээр байгууллагын хоорондын харилцан хяналт ба тэнцэл нь ардчилсан засаглалд чухал.'},
  {id:crypto.randomUUID(), category:'Эдийн засаг', title:'Эрэлт, нийлүүлэлт ба тэнцвэр', summary:'Үнэ хэрхэн тогтдог вэ?', body:'Эрэлт гэдэг нь хэрэглэгч тухайн үнээр худалдан авах хүсэл, боломжтой барааны тоо хэмжээ.\nНийлүүлэлт гэдэг нь үйлдвэрлэгч тухайн үнээр зах зээлд нийлүүлэх хүсэл, боломжтой барааны тоо хэмжээ юм.\nБусад нөхцөл тогтвортой үед эрэлт өсвөл тэнцвэрт үнэ болон тоо хэмжээ өсөх хандлагатай. Үнэ өөрчлөгдөхөд эрэлтийн тоо хэмжээ өөрчлөгдөхийг эрэлт өөрчлөгдөхөөс ялгана.'},
  {id:crypto.randomUUID(), category:'Эрх зүй', title:'Үндсэн хууль ба эрх зүйт төр', summary:'Хууль дээдлэх ёсны үндэс', body:'Эрх зүйт төрийн нэг үндсэн шинж нь хууль дээдлэх ёс юм.\nХүн бүр хууль, шүүхийн өмнө эрх тэгш байх, төрийн байгууллага зөвхөн хуулиар олгосон эрх хэмжээний хүрээнд үйл ажиллагаа явуулах ёстой.\nМонгол Улсын Үндсэн хууль нь бусад хууль тогтоомжийн эрх зүйн суурь болдог.'},
  {id:crypto.randomUUID(), category:'Олон улсын харилцаа', title:'Хатуу, зөөлөн, ухаалаг хүч', summary:'Гадаад бодлогын нөлөөллийн хэрэгслүүд', body:'Хатуу хүч нь цэрэг, эдийн засгийн шахалт зэрэг албадлагын хэрэгслээр нөлөөлөхийг хэлнэ.\nЗөөлөн хүч нь соёл, үнэт зүйл, бодлогын татах чадвараар бусдын сонголтод нөлөөлөх үзэл санаа юм.\nУхаалаг хүч нь нөхцөл байдалд тохируулан хатуу ба зөөлөн хүчний хэрэгслийг оновчтой хослуулан ашиглахыг хэлнэ.'},
  {id:crypto.randomUUID(), category:'Соёл', title:'Соёлын биет ба биет бус өв', summary:'Соёлын өвийг ялган таних нь', body:'Соёлын биет өвд барилга байгууламж, археологийн олдвор, эд өлгийн зүйл зэрэг материаллаг дурсгалууд багтдаг.\nСоёлын биет бус өвд уламжлалт мэдлэг, урлагийн илэрхийлэл, аман уламжлал, зан үйл, баяр ёслол зэрэг багтана.\nЖишээ: Түүхэн барилга бол биет өв; уртын дууны дуулах уламжлал нь биет бус өв.'},
  {id:crypto.randomUUID(), category:'Философи', title:'Эмпиризм ба рационализм', summary:'Мэдлэг хаанаас үүсдэг вэ?', body:'Эмпиризм нь мэдлэгийн эх сурвалжид мэдрэхүйн туршлага, ажиглалтыг онцолдог.\nРационализм нь оюун ухаан, логик эргэцүүллийг мэдлэг олж авах үндсэн хэрэгсэл хэмээн үздэг.\nЭдгээр хандлага нь мэдлэгийн үндэслэл, баталгааны тухай философийн гол хэлэлцүүлгүүдэд хамаарна.'},
  {id:crypto.randomUUID(), category:'Логик', title:'Дедукц ба индукц', summary:'Дүгнэлт хийх хоёр түгээмэл хэлбэр', body:'Дедукц нь ерөнхий үндэслэлээс тухайн тохиолдлын тухай дүгнэлт гаргадаг. Үндэслэлүүд үнэн, бүтэц нь зөв бол дүгнэлт зайлшгүй үнэн байна.\nИндукц нь тодорхой тохиолдлуудын ажиглалтаас ерөнхий дүгнэлтэд хүрэх арга юм. Индуктив дүгнэлт магадлалтай байж болох ч зайлшгүй үнэн байх албагүй.\nЖишээ: «Бүх А нь Б; Х нь А; тэгэхээр Х нь Б» бол дедукц.'}
];

function loadDB() { return JSON.parse(fs.readFileSync(DB_FILE,'utf8')); }
const BACKUP_DAYS=Math.min(14,Math.max(1,Number(process.env.NIIGEMLAB_BACKUP_DAYS)||3));
function dailyBackup(){
  if(!fs.existsSync(DB_FILE))return;
  const root=path.join(DATA_DIR,'backups'),day=new Date().toISOString().slice(0,10),final=path.join(root,day),dest=final+'.pending';
  if(fs.existsSync(path.join(final,'db.json')))return;
  fs.rmSync(dest,{recursive:true,force:true});fs.mkdirSync(dest,{recursive:true,mode:0o700});
  fs.copyFileSync(DB_FILE,path.join(dest,'db.json'));
  fs.chmodSync(path.join(dest,'db.json'),0o600);
  if(fs.existsSync(path.join(DATA_DIR,'arena.json')))fs.copyFileSync(path.join(DATA_DIR,'arena.json'),path.join(dest,'arena.json'));
  if(fs.existsSync(UPLOADS_DIR))fs.cpSync(UPLOADS_DIR,path.join(dest,'uploads'),{recursive:true});
  if(fs.existsSync(final))fs.rmSync(final,{recursive:true,force:true});fs.renameSync(dest,final);
  const days=fs.readdirSync(root).filter(n=>/^\d{4}-\d{2}-\d{2}$/.test(n)).sort().reverse();
  for(const stale of days.slice(BACKUP_DAYS))fs.rmSync(path.join(root,stale),{recursive:true,force:true});
}
function saveDB(db) {
  dailyBackup();
  const tmp = DB_FILE + '.tmp';
  const fd=fs.openSync(tmp,'w',0o600);try{fs.writeFileSync(fd,JSON.stringify(db,null,2));fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
  fs.renameSync(tmp, DB_FILE);
  if(process.platform!=='win32'){let fd;try{fd=fs.openSync(DATA_DIR,'r');fs.fsyncSync(fd)}catch(e){recordOperationError('DB directory sync: '+e.code)}finally{if(fd!==undefined)fs.closeSync(fd)}}
}
function hashPass(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPass(password, stored) {
  if (typeof stored !== 'string') return false;
  const [salt, hash] = stored.split(':');
  if (!salt || !hash || !/^[a-f\d]{128}$/.test(hash)) return false;
  const candidate = hashPass(password, salt).split(':')[1];
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(candidate, 'hex'));
}
// Default quiz id remains stable across migration/re-deployments.
const DEFAULT_QUIZ_ID = '00000000-0000-4000-8000-000000000020';
function defaultQuiz(scoring) {
  const points=Array.isArray(scoring)&&scoring.length===questions.length?scoring:questions.map(()=>1);
  return {id:DEFAULT_QUIZ_ID,title:'Нийгэм судлал — ЭЕШ-ийн 20 асуулт',description:'Нийгэм судлалын 20 асуулттай жишиг сорил.',durationMinutes:30,published:true,
    questions:questions.map((q,i)=>({category:q[0],question:q[1],options:[...q[2]],correct:q[3],explanation:q[4],points:Number.isInteger(points[i])&&points[i]>=1&&points[i]<=20?points[i]:1})),
    createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),revision:1};
}
function migrateQuizDB(db) {
  if (Array.isArray(db.quizzes)) return false;
  db.quizzes=[defaultQuiz(db.scoring)];
  return true;
}
function quizPublic(quiz){
  return {id:quiz.id,title:quiz.title,description:quiz.description||'',durationMinutes:quiz.durationMinutes,published:quiz.published,subject:quiz.subject||'social',kind:quiz.kind||'practice',grade:quiz.grade||'all',difficulty:quiz.difficulty||'mixed',bloomLevel:quiz.bloomLevel||'unclassified',bloomLevels:[...new Set(quiz.questions.map(q=>q.bloomLevel||'unclassified'))],categories:[...new Set(quiz.questions.map(q=>q.category))],
    questionCount:quiz.questions.length,maxPoints:quiz.questions.reduce((n,q)=>n+q.points,0)};
}
// ЭЕШ-ийн A–E, харгалзуулах, нөхөх асуултыг хуучин A–D сорилд нөлөөлөхгүйгээр нэмсэн.
const QUIZ_KINDS=['practice','eesh','exercise'];
const QUESTION_TYPES=['single','matching','fill'];
function normalizeQuiz(source){
  if(!source||typeof source!=='object'||Array.isArray(source))throw {status:400,message:'Тестийн мэдээлэл дутуу байна.'};
  const title=safe(source.title,120),description=safe(source.description,500),durationMinutes=source.durationMinutes,published=source.published;
  const kind=source.kind===undefined?'practice':source.kind;
  if(!QUIZ_KINDS.includes(kind)||title.length<3||typeof source.title!=='string'||source.title.trim().length>120||typeof source.description!=='string'||source.description.trim().length>500||!Number.isInteger(durationMinutes)||durationMinutes<5||durationMinutes>180||typeof published!=='boolean')
    throw {status:400,message:'Төрөл, гарчиг, тайлбар, хугацаа (5–180 минут), нийтлэх төлөвийг шалгана уу.'};
  if(!Array.isArray(source.questions)||source.questions.length<1||source.questions.length>100)
    throw {status:400,message:'Нэг тест 1–100 асуулттай байна.'};
  const normalized=source.questions.map((q,i)=>{
    if(!q||typeof q!=='object'||Array.isArray(q)||typeof q.question!=='string'||typeof q.category!=='string'||!chapters.includes(q.category)||q.question.trim().length<5||q.question.trim().length>1000||!Number.isInteger(q.points)||q.points<1||q.points>20||typeof q.explanation!=='string'||q.explanation.trim().length>1000)
      throw {status:400,message:`${i+1}-р асуултын бүлэг, текст, оноо (1–20), тайлбарыг шалгана уу.`};
    const type=q.type||'single';
    if(!QUESTION_TYPES.includes(type))throw {status:400,message:`${i+1}-р асуултын төрөл буруу.`};
    const itemBloom=q.bloomLevel===undefined?(source.bloomLevel&&BLOOM_LEVELS.includes(source.bloomLevel)?source.bloomLevel:'unclassified'):q.bloomLevel;
    if(!BLOOM_ALLOWED.includes(itemBloom))throw {status:400,message:`${i+1}-р асуултын Блумын түвшин буруу.`};
    if(q.topic!==undefined && (typeof q.topic!=='string' || q.topic.length>150))throw {status:400,message:'Дэд сэдэв 150 тэмдэгтээс ихгүй байна.'};
    const topic=safe(q.topic||'',150);
    const sourceRef=q.sourceRef===undefined?'':safe(q.sourceRef,250);
    if(q.sourceRef!==undefined&&(typeof q.sourceRef!=='string'||q.sourceRef.length>250))throw {status:400,message:`${i+1}-р асуултын эх сурвалж 250 тэмдэгтээс ихгүй байна.`};
    const reviewStatus=q.reviewStatus===undefined?'pending':q.reviewStatus;
    if(!['pending','approved','needs-fix'].includes(reviewStatus))throw {status:400,message:`${i+1}-р асуултын хяналтын төлөв буруу.`};
    const imageId=q.imageId?pro.imageRef(q.imageId):undefined;
    if(imageId&&!loadDB().examImages?.some(x=>x.id===imageId&&x.subject===(source.subject||'social')))throw {status:400,message:'Зургийн хичээл тохирохгүй.'};
    const base={...(topic?{topic}:{}),...(imageId?{imageId}:{}),type,category:q.category,question:q.question.trim(),points:q.points,explanation:q.explanation.trim(),bloomLevel:itemBloom,sourceRef,reviewStatus};
    if(type==='single'){
      const count=kind==='eesh'?5:4;
      if(!Array.isArray(q.options)||q.options.length!==count||q.options.some(o=>typeof o!=='string'||!o.trim()||o.trim().length>250)||new Set(q.options.map(o=>o.trim().toLocaleLowerCase('mn-MN'))).size!==count||!Number.isInteger(q.correct)||q.correct<0||q.correct>=count)
        throw {status:400,message:`${i+1}-р асуулт ${count} ялгаатай сонголт (A–${count===5?'E':'D'}) болон нэг зөв хариутай байна.`};
      return {...base,options:q.options.map(o=>o.trim()),correct:q.correct};
    }
    if(type==='matching'){
      if(!Array.isArray(q.pairs)||q.pairs.length<2||q.pairs.length>8||q.pairs.some(pair=>!pair||typeof pair.left!=='string'||typeof pair.right!=='string'||!pair.left.trim()||!pair.right.trim()||pair.left.trim().length>250||pair.right.trim().length>250))
        throw {status:400,message:`${i+1}-р харгалзуулах даалгавар 2–8 зөв хослолтой байна.`};
      if(new Set(q.pairs.map(x=>x.left.trim().toLocaleLowerCase('mn-MN'))).size!==q.pairs.length||new Set(q.pairs.map(x=>x.right.trim().toLocaleLowerCase('mn-MN'))).size!==q.pairs.length)
        throw {status:400,message:`${i+1}-р харгалзуулах даалгаварт давхардсан нэр, тайлбар байж болохгүй.`};
      return {...base,pairs:q.pairs.map(pair=>({left:pair.left.trim(),right:pair.right.trim()}))};
    }
    if(!Array.isArray(q.accepted)||q.accepted.length<1||q.accepted.length>8||q.accepted.some(x=>typeof x!=='string'||!x.trim()||x.trim().length>160))
      throw {status:400,message:`${i+1}-р нөхөх даалгаврын зөв хариулт (1–8 хувилбар) дутуу байна.`};
    return {...base,accepted:[...new Set(q.accepted.map(x=>x.trim()))]};
  });
  const subject=source.subject===undefined?'social':String(source.subject);
  if(!['social','history'].includes(subject))throw {status:400,message:'Хичээлийн сонголт буруу.'};
  const permitted=subject==='history'?['Монголын эртний түүх', 'Монголын дундад зууны түүх', 'Монголын шинэ үеийн түүх', 'Монголын орчин үеийн түүх', 'Дэлхийн түүх']:['Нийгэм', 'Социологи', 'Улс төр', 'Эдийн засаг', 'Эрх зүй', 'Олон улсын харилцаа', 'Соёл', 'Философи', 'Логик'];
  if(normalized.some(q=>!permitted.includes(q.category)))throw {status:400,message:'Сонгосон хичээл болон асуултын бүлэг тохирохгүй байна.'};
  const grade=source.grade===undefined?'all':String(source.grade), difficulty=source.difficulty===undefined?'mixed':String(source.difficulty);
  if(!['all','6','7','8','9','10','11','12'].includes(grade)||!['mixed','basic','intermediate','advanced'].includes(difficulty))throw {status:400,message:'Анги болон хуучин түвшний өгөгдөл буруу.'};
  const bloomLevel=source.bloomLevel===undefined?'unclassified':source.bloomLevel;
  if(!BLOOM_ALLOWED.includes(bloomLevel)&&bloomLevel!=='mixed')throw {status:400,message:'Блумын түвшин буруу.'};
  return {title,description,durationMinutes,published,subject,kind,grade,difficulty,bloomLevel,questions:normalized};
}
const ADMIN_EMAIL='tserenjamts90@gmail.com';
async function askSecret() {
  if (process.env.NIIGEMLAB_ADMIN_PASSWORD) return process.env.NIIGEMLAB_ADMIN_PASSWORD;
  if (!process.stdin.isTTY) throw new Error('Анхны админы нууц үг тохируулаагүй байна. NIIGEMLAB_ADMIN_PASSWORD орчны хувьсагч тохируулна уу.');
  process.stdout.write('Анхны админы нууц үгээ оруулна уу (дэлгэцэд харагдахгүй): ');
  return new Promise(resolve=>{
    let password='';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const handle=(chars)=>{
      for(const ch of chars){
        if(ch==='\r'||ch==='\n'){process.stdin.off('data',handle);process.stdin.setRawMode(false);process.stdin.pause();process.stdout.write('\n');resolve(password);return}
        if(ch==='\u0003'){process.stdout.write('\n');process.exit(1)}
        if(ch==='\u007f'||ch==='\b')password=password.slice(0,-1);
        else if(ch>=' '&&password.length<128)password+=ch;
      }
    };
    process.stdin.on('data',handle);
  });
}
async function initialize() {
  fs.mkdirSync(path.dirname(DB_FILE),{recursive:true});
  fs.mkdirSync(UPLOADS_DIR,{recursive:true});
  if (fs.existsSync(DB_FILE)) {
    dailyBackup();
    const db=loadDB();if(migrateQuizDB(db)) {saveDB(db);console.log('Өмнөх 20 асуултын тестийг удирдлагын хэсэгт шилжүүллээ.');}
    restoreAttempts();return;
  }
  const adminPassword=await askSecret();
  if (adminPassword.length<8 || adminPassword.length>128) throw new Error('Админы нууц үг 8–128 тэмдэгттэй байх ёстой. Серверийг дахин асаана уу.');
  const admin={id:crypto.randomUUID(),full:'Сайтын админ',username:ADMIN_EMAIL,email:ADMIN_EMAIL,role:'admin',password:hashPass(adminPassword),access:{test:true,knowledge:true},createdAt:new Date().toISOString()};
  const scoring=questions.map(()=>1);saveDB({users:[admin],knowledge:seedKnowledge(),results:[],scoring,quizzes:[defaultQuiz(scoring)]});
  console.log('Админы бүртгэл үүслээ: '+ADMIN_EMAIL);
}
function json(res, code, body, cookie) {
  const h = {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'"};
  if(cookie) h['Set-Cookie']=cookie;
  res.writeHead(code,h);res.end(JSON.stringify(body));
}
function fail(res, code, msg) {json(res,code,{error:msg});}
function publicUser(user) {
  if(!user) return null;
  return {id:user.id, full:user.full, email:emailFor(user), legacyUsername:emailFor(user)?null:user.username, role:user.role, access:isContentAdmin(user)?{test:true,knowledge:true,manageStudents:user.role==='admin'}:{...PERM,...user.access}, createdBy:user.createdBy||null,emailVerified:user.emailVerified===true,verificationRequired:user.verificationRequired===true, createdAt:user.createdAt};
}
function getToken(req) {return (req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('niigemlab_sid='))?.slice('niigemlab_sid='.length)||'';}
function userFor(req, db) {
  const token = getToken(req); const s = sessions.get(hashedToken(token));
  if(!s || s.expires < Date.now()) {if(s){sessions.delete(hashedToken(token));persistSessions();}return null;}
  return db.users.find(u=>u.id===s.uid)||null;
}
function needUser(req,res,db) {const u=userFor(req,db);if(!u)fail(res,401,'Нэвтэрнэ үү.');return u;}
function isContentAdmin(u){return u?.role==='admin'||u?.role==='assistant_admin';}
function allowed(u, scope) {return Boolean(u && (isContentAdmin(u)||u.access?.[scope]===true));}
function setCookie(token, maxAge=43200, req) {const secure = req.headers['x-forwarded-proto']==='https' || req.socket.encrypted; return `niigemlab_sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure?'; Secure':''}`;}
function bodyJSON(req) {return new Promise((resolve,reject)=>{let n=0,data='';req.on('data',chunk=>{n+=chunk.length;if(n>MAX_BODY){reject({status:413,message:'Мэдээлэл хэт том байна.'});req.destroy();return;}data+=chunk;});req.on('end',()=>{try{resolve(JSON.parse(data||'{}'))}catch{reject({status:400,message:'JSON мэдээлэл буруу байна.'})}});req.on('error',reject)})}
const safe = (v,max=2000)=>typeof v==='string'?v.trim().slice(0,max):'';
const chapters = ['Нийгэм','Социологи','Улс төр','Эдийн засаг','Эрх зүй','Олон улсын харилцаа','Соёл','Философи','Логик','Монголын эртний түүх','Монголын дундад зууны түүх','Монголын шинэ үеийн түүх','Монголын орчин үеийн түүх','Дэлхийн түүх'];
function validMeta({title,category,summary,topic}) {
  return title.length>=3 && chapters.includes(category) && summary.length<=250 && topic.length<=100;
}
async function readBinary(req, maxBytes=MAX_UPLOAD) {
  const declared=Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared>maxBytes) throw {status:413,message:'Файл 12 MB-аас их байж болохгүй.'};
  let total=0; const chunks=[];
  for await (const chunk of req) {
    total+=chunk.length;
    if(total>maxBytes)throw {status:413,message:'Файл 12 MB-аас их байж болохгүй.'};
    chunks.push(chunk);
  }
  if (!total) throw {status:400,message:'Хоосон файл оруулж болохгүй.'};
  return Buffer.concat(chunks,total);
}
function matchesSignature(extension,bytes) {
  if(extension==='.pdf') return bytes.subarray(0,5).toString('ascii')==='%PDF-';
  if(extension==='.docx'||extension==='.pptx')return bytes.subarray(0,4).equals(Buffer.from([0x50,0x4b,0x03,0x04]));
  if(extension==='.doc'||extension==='.ppt')return bytes.subarray(0,8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]));
  return false;
}
function percent(correct,total){return total>0?Math.round(correct/total*1000)/10:0;}
function scorePercent(result){return Number.isFinite(result.maxPoints) && result.maxPoints>0 && Number.isFinite(result.earnedPoints) ? percent(result.earnedPoints,result.maxPoints) : percent(result.correct,result.total);}
function validScoring(db){const legacy=db.quizzes?.find(q=>q.id===DEFAULT_QUIZ_ID);return legacy?.questions?.length===questions.length?legacy.questions.map(q=>q.points):(Array.isArray(db.scoring) && db.scoring.length===questions.length && db.scoring.every(x=>Number.isInteger(x)&&x>=1&&x<=20) ? db.scoring : questions.map(()=>1));}
function teacherMayManage(user){return user?.role==='teacher' && allowed(user,'manageStudents');}
function teacherCanSeeStudent(viewer,target){return teacherMayManage(viewer) && target?.role==='student' && target.createdBy===viewer.id;}

const advice = {
  'Нийгэм':'Нийгмийн бүтэц, нийгэмшил, статус ба үүргийн ойлголтуудыг жишээгээр давтаарай.',
  'Социологи':'Нийгмийн онолуудыг гол төлөөлөгч, үндсэн санаа, хэрэглээний жишээгээр харьцуулаарай.',
  'Улс төр':'Ардчилал, төрийн эрх мэдлийн хуваарилалт, иргэдийн оролцоог хүснэгтээр нэгтгээрэй.',
  'Эдийн засаг':'Эрэлт, нийлүүлэлт, инфляц болон тооцооны бодлогуудыг алхамтайгаар бодож давтаарай.',
  'Эрх зүй':'Эрх зүйн харилцаа, Үндсэн хууль болон хууль дээдлэх зарчмыг жишээгээр тайлбарлаарай.',
  'Олон улсын харилцаа':'Олон улсын байгууллага, гадаад бодлогын хэрэгсэл ба хүчний төрлүүдийг харьцуулаарай.',
  'Соёл':'Соёлын өв, соёлын ялгаа ба соёлын өөрчлөлтийн жишээг ангилан сураарай.',
  'Философи':'Философийн урсгалууд, гол ойлголт, төлөөлөгчдийн байр суурийг харьцуулж уншаарай.',
  'Логик':'Дедукц, индукц, бодомж болон дүгнэлтийн алдаатай жишээг ялгаж дасгал хийж үзээрэй.'
};
function markMetric(db,name){
  if(!['registration','demoCompleted','quizSubmitted','classJoined'].includes(name))return;
  db.analytics??={};const day=new Date().toISOString().slice(0,10);
  db.analytics[day]??={};db.analytics[day][name]=(db.analytics[day][name]||0)+1;
  const keys=Object.keys(db.analytics).sort();for(const old of keys.slice(0,-90))delete db.analytics[old];
}
const questionFingerprint=q=>crypto.createHash('sha256').update((q.type||'single')+'|'+q.question).digest('hex').slice(0,20);
// Answer-key revisions must never be mixed in item statistics; preserve old reviewQueue fingerprints.
const questionContentSignature=q=>crypto.createHash('sha256').update(JSON.stringify({type:q.type||'single',question:q.question,options:q.options||[],correct:q.correct,pairs:q.pairs||[],accepted:q.accepted||[],points:q.points})).digest('hex').slice(0,24);
function updateReviewQueue(db,userId,qs,evaluation,refs){
  db.reviewQueue??=[];
  const now=Date.now();
  qs.forEach((q,i)=>{
    const ref=refs?.[i];if(!ref?.quizId||!Number.isInteger(ref.index))return;
    const fp=questionFingerprint(q),prev=db.reviewQueue.find(x=>x.userId===userId&&x.quizId===ref.quizId&&x.index===ref.index&&x.fingerprint===fp);
    const success=evaluation[i].success;
    if(!prev && success)return;
    let item=prev;
    if(!item){item={id:crypto.randomUUID(),userId,quizId:ref.quizId,index:ref.index,fingerprint:fp,category:q.category,box:0,wrongCount:0};db.reviewQueue.push(item)}
    item.box=success?Math.min(5,(item.box||0)+1):0;
    if(!success)item.wrongCount++;
    item.lastAttemptAt=new Date().toISOString();
    item.dueAt=new Date(now+[0,1,3,7,14,30][item.box]*86400000).toISOString();
  });
}
// v14: private daily plan, streak and milestone badges computed from actual user results.
function personalPlan(db,user){
 const attempts=db.results.filter(x=>x.userId===user.id).sort((a,b)=>b.date.localeCompare(a.date));
 const due=(db.reviewQueue||[]).filter(x=>x.userId===user.id&&Date.parse(x.dueAt)<=Date.now()&&findReviewQuestion(db,x));
 const scores=new Map();
 for(const item of attempts.slice(0,15).reverse())for(const [category,d] of Object.entries(item.byCategory||{})){
   if(!chapters.includes(category)||!d.maxPoints)continue;
   const prev=scores.get(category)||{earned:0,max:0};prev.earned+=(d.earnedPoints??d.correct);prev.max+=d.maxPoints;scores.set(category,prev);
 }
 const weak=[...scores.entries()].map(([category,s])=>({category,percent:percent(s.earned,s.max)})).sort((a,b)=>a.percent-b.percent).slice(0,3);
 const published=(db.quizzes||[]).filter(x=>x.published);
 const tasks=[];
 if(due.length)tasks.push({kind:'review',title:`Хугацаа нь болсон ${Math.min(due.length,10)} асуултаа давтах`,detail:'Алдсан ойлголтуудаа шинэ давтамжаар бататгана',count:Math.min(due.length,10)});
 for(const w of weak){const q=published.find(x=>(x.kind||'practice')==='practice'&&x.questions.some(i=>i.category===w.category))||published.find(x=>x.questions.some(i=>i.category===w.category));if(q)tasks.push({kind:q.kind==='eesh'?'exam':q.kind==='exercise'?'exercise':'quiz',title:`${w.category}: ${w.percent}% — сэдвийн сорил`,detail:advice[w.category]||'',quizId:q.id,category:w.category});}
 if(tasks.length<3){const e=published.find(x=>(x.kind||'practice')==='eesh');if(e)tasks.push({kind:'exam',title:'ЭЕШ-ийн жишиг шалгалтаар өөрийгөө сорих',detail:'Хугацаатай орчинд шалгалтаа ажиллаарай',quizId:e.id})}
 if(!tasks.length)tasks.push({kind:'demo',title:'10 үнэгүй холимог даалгавар',detail:'Сонгох, харгалзуулах, нөхөх даалгавраар өөрийгөө сорих'});
 const localDay=date=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Ulaanbaatar',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
 const activity=new Set(attempts.map(r=>localDay(new Date(r.date))));let streak=0;
 const nowDay=localDay(new Date());const pivot=new Date(nowDay+'T00:00:00Z');
 for(let i=0;i<365;i++){const day=new Date(pivot.getTime()-i*86400000).toISOString().slice(0,10);if(activity.has(day))streak++;else if(i===0)continue;else break;}
 const quizAttempts=attempts.filter(x=>x.quizKind!=='free-demo');
 const flags=[{id:'first',name:'Эхний сорил',earned:attempts.length>=1},{id:'five',name:'5 сорил гүйцэтгэсэн',earned:attempts.length>=5},{id:'ten',name:'10 сорил гүйцэтгэсэн',earned:attempts.length>=10},{id:'perfect',name:'100%-ийн амжилт',earned:attempts.some(x=>scorePercent(x)===100&&x.total>=5)},{id:'streak3',name:'3 өдөр дараалан',earned:streak>=3},{id:'exam',name:'ЭЕШ симулятор',earned:quizAttempts.some(x=>x.examMode===true)}];
 return {dailyTarget:Number.isInteger(user.dailyTarget)&&user.dailyTarget>=1&&user.dailyTarget<=10?user.dailyTarget:2,completedToday:attempts.filter(r=>localDay(new Date(r.date))===nowDay).length,tasks:tasks.slice(0,3),weak,reviewDue:due.length,reviewTotal:(db.reviewQueue||[]).filter(x=>x.userId===user.id&&findReviewQuestion(db,x)).length,streak,badges:flags,attempts:attempts.length};
}
function itemStatistics(db){
 const map=new Map();
 for(const result of db.results){if(!Array.isArray(result.itemResponses))continue;const score=scorePercent(result);
   for(const item of result.itemResponses){if(typeof item.quizId!=='string'||!Number.isInteger(item.index)||typeof item.fingerprint!=='string')continue;
     const key=item.quizId+'|'+item.index+'|'+item.fingerprint;
     let row=map.get(key);if(!row){row={quizId:item.quizId,index:item.index,fingerprint:item.fingerprint,n:0,correct:0,options:{},durations:[],high:[],low:[]};map.set(key,row)}
     row.n++;if(item.success)row.correct++;if(Number.isInteger(item.choice)){row.options[item.choice]=(row.options[item.choice]||0)+1}
     if(Number.isFinite(item.seconds)&&item.seconds>=0&&item.seconds<=3600)row.durations.push(item.seconds);
     if(score>=75)row.high.push(item.success?1:0);if(score<=40)row.low.push(item.success?1:0);
   }
 }
 return [...map.values()].flatMap(x=>{
   const q=db.quizzes?.find(y=>y.id===x.quizId),item=q?.questions?.[x.index];
   if(!item||questionContentSignature(item)!==x.fingerprint)return [];
   const discr=x.high.length>=3&&x.low.length>=3?Math.round((x.high.reduce((a,b)=>a+b,0)/x.high.length-x.low.reduce((a,b)=>a+b,0)/x.low.length)*100)/100:null;
   return [{quizId:x.quizId,quizTitle:q.title,index:x.index,question:item.question,category:item.category,bloomLevel:item.bloomLevel||'unclassified',count:x.n,accuracy:percent(x.correct,x.n),avgSeconds:x.durations.length?Math.round(x.durations.reduce((a,b)=>a+b,0)/x.durations.length):null,options:x.n>=5?x.options:{},discrimination:discr,flag:x.n>=10&&(percent(x.correct,x.n)<20||discr!==null&&discr<0)?'review':'insufficient'}];
 }).sort((a,b)=>(a.flag==='review'?-1:1)-(b.flag==='review'?-1:1)||b.count-a.count).slice(0,300);
}
function findReviewQuestion(db,item){
 const quiz=db.quizzes?.find(q=>q.id===item.quizId&&q.published);
 const question=quiz?.questions?.[item.index];
 return question&&questionFingerprint(question)===item.fingerprint?{quiz,question}:null;
}
function progressFor(db,viewer,target){
  const ordered=db.results.filter(r=>r.userId===target.id).sort((a,b)=>new Date(a.date)-new Date(b.date));
  const rows=ordered.slice(-30).map(r=>({id:r.id,date:r.date,correct:r.correct,total:r.total,earnedPoints:r.earnedPoints??r.correct,maxPoints:r.maxPoints??r.total,percent:scorePercent(r)}));
  const group=new Map();let categoryAttempts=0;
  for(const result of ordered) {
    if(!result.byCategory||typeof result.byCategory!=='object')continue;
    categoryAttempts++;
    for(const [category,detail] of Object.entries(result.byCategory)){
      if(!chapters.includes(category)||!detail||!Number.isFinite(detail.total)||!Number.isFinite(detail.correct)||detail.total<=0||detail.correct<0||detail.correct>detail.total)continue;
      const agg=group.get(category)||{category,correct:0,total:0,earnedPoints:0,maxPoints:0};agg.correct+=detail.correct;agg.total+=detail.total;agg.earnedPoints+=Number.isFinite(detail.earnedPoints)?detail.earnedPoints:detail.correct;agg.maxPoints+=Number.isFinite(detail.maxPoints)?detail.maxPoints:detail.total;group.set(category,agg);
    }
  }
  const categories=[...group.values()].map(x=>({...x,percent:percent(x.earnedPoints,x.maxPoints)})).sort((a,b)=>a.percent-b.percent||a.category.localeCompare(b.category));
  const recent=ordered.slice(-5).map(scorePercent);
  const previous=ordered.slice(-10,-5).map(scorePercent);
  const avg=items=>items.length?Math.round(items.reduce((sum,v)=>sum+v,0)/items.length*10)/10:null;
  const weak=categories.filter(x=>x.percent<75).slice(0,3).map(x=>({category:x.category,percent:x.percent,tip:advice[x.category],resources:allowed(viewer,'knowledge')?db.knowledge.filter(k=>k.category===x.category).slice(0,3).map(k=>({id:k.id,title:k.title,kind:k.kind||'article'})):[]}));
  return {
    student:{id:target.id,full:target.full,role:target.role},
    summary:{attempts:ordered.length,mean:avg(ordered.map(scorePercent)),best:ordered.length?Math.max(...ordered.map(scorePercent)):null,latest:rows.length?rows[rows.length-1].percent:null,recentAverage:avg(recent),previousAverage:avg(previous),categoryAttempts},
    trend:rows,categories,weak,legacyCount:ordered.length-categoryAttempts
  };
}
function maySeeProgress(viewer,target){
  if(!target)return false;
  if(viewer.id===target.id)return true;
  if(viewer.role==='admin')return true;
  return teacherCanSeeStudent(viewer,target);
}

// Free demo: questions come first from published tests and published exercise bank.
// No correct keys, accepted texts, or matching pairs are exposed until submission.
const demoExtra=[
  {type:'matching',category:'Социологи',question:'Нийгмийн судалгааны аргыг тодорхойлолттой нь харгалзуулна уу.',pairs:[{left:'Асуулга',right:'Стандарт асуултаар мэдээлэл цуглуулах'},{left:'Ярилцлага',right:'Асууж тодруулах замаар мэдээлэл авах'},{left:'Ажиглалт',right:'Үйл явцыг шууд ажиглан тэмдэглэх'},{left:'Баримт бичгийн шинжилгээ',right:'Бичмэл болон цахим эх сурвалж судлах'}],explanation:'Нийгмийн судалгааны аргууд мэдээлэл цуглуулах хэлбэрээрээ ялгаатай.'},
  {type:'matching',category:'Улс төр',question:'Төрийн эрх мэдлийг чиг үүрэгтэй нь харгалзуулна уу.',pairs:[{left:'Хууль тогтоох',right:'Хууль батлах'},{left:'Гүйцэтгэх',right:'Бодлогыг хэрэгжүүлэх'},{left:'Шүүх',right:'Маргааныг хуулийн дагуу шийдвэрлэх'}],explanation:'Эрх мэдэл хуваарилах зарчим нь чиг үүргийг салгаж, харилцан хяналтыг дэмждэг.'},
  {type:'matching',category:'Соёл',question:'Соёлын жишээг тохирох төрөлтэй нь харгалзуулна уу.',pairs:[{left:'Түүхэн барилга',right:'Соёлын биет өв'},{left:'Уртын дуу дуулах уламжлал',right:'Соёлын биет бус өв'},{left:'Хэл',right:'Харилцааны бэлгэ тэмдгийн тогтолцоо'}],explanation:'Соёлын биет өв материаллаг хэлбэртэй, биет бус өв уламжлал, мэдлэг, зан үйлийг хамардаг.'},
  {type:'fill',category:'Эдийн засаг',question:'Бусад нөхцөл тогтвортой үед үнэ өсөхөд эрэлтийн тоо хэмжээ ихэвчлэн □□□□. (нэг үгээр нөх)',accepted:['буурна','багасна'],explanation:'Эрэлтийн хууль ёсоор бусад нөхцөл тогтвортой үед үнэ өсөхөд эрэлтийн тоо хэмжээ буурах хандлагатай.'},
  {type:'fill',category:'Философи',question:'Ерөнхий үндэслэлээс тодорхой тохиолдлын тухай дүгнэлт гаргах логикийн аргыг □□□□ гэнэ.',accepted:['дедукц','дедукци'],explanation:'Дедукц нь ерөнхий үндэслэлээс тусгай дүгнэлт гаргадаг.'},
  {type:'fill',category:'Эрх зүй',question:'Монгол Улсын бусад хуулийн эрх зүйн суурь нь □□□□ хууль юм.',accepted:['Үндсэн','үндсэн'],explanation:'Үндсэн хууль нь эрх зүйн тогтолцооны суурь хууль мөн.'},
  {type:'matching',category:'Эдийн засаг',question:'Эдийн засгийн ойлголтыг утгатай нь харгалзуулна уу.',pairs:[{left:'Инфляц',right:'Үнийн ерөнхий түвшний тогтвортой өсөлт'},{left:'Ажилгүйдэл',right:'Ажиллах хүсэлтэй, боломжтой ч ажилгүй байх'},{left:'ДНБ',right:'Улсын нутаг дэвсгэрт үйлдвэрлэсэн эцсийн бараа, үйлчилгээний нийт үнэ цэнэ'}],explanation:'Эдгээр нь макро эдийн засгийн үндсэн хэмжигдэхүүн юм.'},
  {type:'matching',category:'Олон улсын харилцаа',question:'Олон улсын харилцааны нөлөөллийн аргуудыг ялган харгалзуулна уу.',pairs:[{left:'Хатуу хүч',right:'Албадлага, шахалтаар нөлөөлөх'},{left:'Зөөлөн хүч',right:'Соёл, үнэт зүйлээр татах'},{left:'Ухаалаг хүч',right:'Хатуу ба зөөлөн хэрэгслийг хослуулах'}],explanation:'Хүчний эдгээр төрлүүд нь нөлөөлөх арга хэрэгслээрээ ялгаатай.'},
  {type:'matching',category:'Логик',question:'Логик дүгнэлтийн төрлүүдийг жишээтэй нь харгалзуулна уу.',pairs:[{left:'Дедукц',right:'Ерөнхий дүрмийг тухайн тохиолдолд хэрэглэх'},{left:'Индукц',right:'Тусгай ажиглалтуудаас ерөнхий дүгнэлт хийх'},{left:'Аналоги',right:'Төстэй шинжээр өөр тохиолдлыг таамаглах'}],explanation:'Дедукц, индукц, аналоги нь өөр өөр хэлбэрийн дүгнэлт юм.'},
  {type:'matching',category:'Нийгэм',question:'Нийгмийн бүтэцтэй холбоотой ойлголтуудыг харгалзуулна уу.',pairs:[{left:'Нийгмийн статус',right:'Хувь хүний нийгэмд эзлэх байр суурь'},{left:'Нийгмийн үүрэг',right:'Байр суурьтай холбоотой хүлээгддэг зан үйл'},{left:'Нийгмийн хэм хэмжээ',right:'Хүмүүсийн зан үйлийг зохицуулах дүрэм'}],explanation:'Статус нь байр суурь, үүрэг нь түүнээс хүлээдэг зан үйл юм.'},
  {type:'matching',category:'Философи',question:'Мэдлэгийн талаарх хандлагыг онцолдог зүйлтэй нь харгалзуулна уу.',pairs:[{left:'Эмпиризм',right:'Мэдрэхүйн туршлага, ажиглалт'},{left:'Рационализм',right:'Оюун ухаан, логик үндэслэл'},{left:'Скептицизм',right:'Мэдлэгийн баталгаанд эргэлзэн хандах'}],explanation:'Эдгээр нь мэдлэгийн эх сурвалж болон баталгаанд өөр өөр байр сууринаас ханддаг.'},
  {type:'matching',category:'Соёл',question:'Соёлын бүрдэл хэсгийг тайлбартай нь харгалзуулна уу.',pairs:[{left:'Бэлгэ тэмдэг',right:'Тодорхой утга илэрхийлдэг дохио, дүрс, зүйл'},{left:'Үнэлэмж',right:'Сайн муу, чухал эсэх талаарх үзэл'},{left:'Хэл',right:'Утга дамжуулах тэмдгийн тогтолцоо'}],explanation:'Соёлын бэлгэ тэмдэг, үнэлэмж, хэл нь өөр өөр чиг үүрэгтэй.'},
  {type:'fill',category:'Социологи',question:'Хүн нийгмийн хэм хэмжээ, үнэт зүйл, үүргийг сурч эзэмших үйл явцыг □□□□ гэнэ.',accepted:['нийгэмшилт','нийгэмших үйл явц'],explanation:'Нийгэмшилт нь хувь хүн нийгмийн амьдралд оролцож сурах үйл явц.'},
  {type:'fill',category:'Соёл',question:'Соёлын биет бус өвийн нэг жишээ нь Монголын □□□□ дуулах уламжлал юм.',accepted:['уртын дуу','уртын дууг'],explanation:'Уртын дуу дуулах уламжлал нь соёлын биет бус өвд багтдаг.'},
  {type:'fill',category:'Эдийн засаг',question:'Үйлдвэрлэгч тухайн үнээр зах зээлд нийлүүлэхэд бэлэн бүтээгдэхүүний тоо хэмжээг □□□□ гэнэ.',accepted:['нийлүүлэлтийн тоо хэмжээ'],explanation:'Үнэ өөрчлөгдөхөд нийлүүлэлтийн тоо хэмжээ өөрчлөгдөхийг нийлүүлэлт бүхэлдээ өөрчлөгдөхөөс ялгана.'},
  {type:'fill',category:'Улс төр',question:'Улсын хууль батлах чиг үүргийг төрийн □□□□ эрх мэдэл хэрэгжүүлдэг.',accepted:['хууль тогтоох'],explanation:'Хууль тогтоох эрх мэдэл нь төрийн эрх мэдлийн хуваарилалтын нэг хэсэг.'},
  {type:'fill',category:'Олон улсын харилцаа',question:'Соёл, үнэт зүйл, бодлогын татах чадвараар нөлөөлөхийг □□□□ хүч гэдэг.',accepted:['зөөлөн'],explanation:'Зөөлөн хүч нь албадлагаас илүү татах чадвараар нөлөөлдөг.'},
  {type:'fill',category:'Логик',question:'Тодорхой тохиолдлуудаас ерөнхий дүгнэлт хийх аргыг □□□□ гэдэг.',accepted:['индукц','индукци'],explanation:'Индуктив дүгнэлт нь ажиглалтад суурилсан ерөнхий дүгнэлт юм.'}
];
function shuffled(items){const out=[...items];for(let i=out.length-1;i>0;i--){const j=crypto.randomInt(i+1);[out[i],out[j]]=[out[j],out[i]]}return out;}
function demoSnapshot(q){
  const type=q.type||'single',common={type,category:q.category,question:q.question,explanation:q.explanation||'',bloomLevel:q.bloomLevel||'unclassified'};
  if(type==='single')return {...common,options:[...q.options],correct:q.correct,points:1};
  if(type==='fill')return {...common,accepted:[...q.accepted],points:2};
  const pairs=q.pairs.map(p=>({...p})),order=shuffled(pairs.map((_,i)=>i));
  if(order.length>1 && order.every((v,i)=>v===i))order.push(order.shift());
  return {...common,pairs,rightChoices:order.map(i=>pairs[i].right),correctIndices:pairs.map((_,i)=>order.indexOf(i)),points:pairs.length};
}
function createDemoSample(db){
  const visible=(db.quizzes||[]).filter(q=>q.published);
  const single=visible.flatMap(q=>q.questions.filter(x=>(x.type||'single')==='single'));
  const exercise=visible.filter(q=>(q.kind||'practice')==='exercise').flatMap(q=>q.questions);
  const pools={single:[...single,...questions.map(q=>({type:'single',category:q[0],question:q[1],options:q[2],correct:q[3],explanation:q[4]}))],matching:exercise.filter(q=>q.type==='matching').concat(demoExtra.filter(q=>q.type==='matching')),fill:exercise.filter(q=>q.type==='fill').concat(demoExtra.filter(q=>q.type==='fill'))};
  const picked=[],seen=new Set();
  for(const [type,n] of [['single',4],['matching',3],['fill',3]]){
    const prioritized=pools[type],fromBank=shuffled(prioritized.slice(0,type==='single'?single.length:exercise.filter(q=>q.type===type).length)),fallback=shuffled(prioritized.slice(type==='single'?single.length:exercise.filter(q=>q.type===type).length));
    let count=0;
    for(const q of [...fromBank,...fallback]){
      const key=q.question.trim().toLocaleLowerCase('mn-MN');if(seen.has(key))continue;
      seen.add(key);picked.push(demoSnapshot(q));if(++count===n)break;
    }
    if(count<n)throw new Error('Үнэгүй демогийн асуултын сан дутуу байна.');
  }
  return shuffled(picked);
}
function validDemoAnswer(q,a){
  if(a===null)return true;
  if(q.type==='single')return Number.isInteger(a)&&a>=0&&a<q.options.length;
  if(q.type==='fill')return typeof a==='string'&&a.length<=250;
  return Array.isArray(a)&&a.length===q.pairs.length&&a.every(v=>v===null||(Number.isInteger(v)&&v>=0&&v<q.pairs.length))&&new Set(a.filter(v=>v!==null)).size===a.filter(v=>v!==null).length;
}
function evaluateDemoAnswer(q,a){
  const base={type:q.type,category:q.category,question:q.question,points:q.points,explanation:q.explanation};
  if(q.type==='single'){
    const correct=a===q.correct;
    return {...base,correct,earnedPoints:correct?1:0,yourAnswer:a===null?'Хариулаагүй':q.options[a],correctAnswer:q.options[q.correct]};
  }
  if(q.type==='fill'){
    const canonical=s=>String(s||'').normalize('NFC').trim().replace(/\s+/g,' ').toLocaleLowerCase('mn-MN');
    const correct=typeof a==='string'&&q.accepted.some(x=>canonical(a)===canonical(x));
    return {...base,correct,earnedPoints:correct?q.points:0,yourAnswer:!a?'Хариулаагүй':a,correctAnswer:q.accepted.join(' / ')};
  }
  const successes=a===null?0:a.filter((v,i)=>v===q.correctIndices[i]).length;
  return {...base,correct:successes===q.pairs.length,earnedPoints:successes,yourAnswer:a===null?'Хариулаагүй':q.pairs.map((p,i)=>`${p.left} → ${a[i]===null?'Хариулаагүй':q.rightChoices[a[i]]}`).join('; '),correctAnswer:q.pairs.map(p=>`${p.left} → ${p.right}`).join('; ')};
}
function quizSnapshots(items){
  return items.map(q=>{
        const type=q.type||'single';
        if(type==='matching'){
          const rights=q.pairs.map(p=>p.right);let order=rights.map((_,i)=>i);
          for(let i=order.length-1;i>0;i--){const j=crypto.randomInt(i+1);[order[i],order[j]]=[order[j],order[i]];}
          if(order.every((v,i)=>v===i))order.push(order.shift());
          return {...q,type,pairs:q.pairs.map(p=>({...p})),rightChoices:order.map(i=>rights[i]),correctIndices:q.pairs.map((_,i)=>order.indexOf(i))};
        }
        if(type==='fill')return {...q,type,accepted:[...q.accepted]};
        return {...q,type:'single',options:[...q.options]};
  });
}
const staticCache=new Map();
function serveFile(req,res,p) {
  const allowedFiles = {'/pro-admin.html':'pro-admin.html','/pro-admin.js':'pro-admin.js','/pro.css':'pro.css','/quality.css':'quality.css','/picture-admin.html':'picture-admin.html','/picture-admin-ui.js':'picture-admin-ui.js','/studio.html':'studio.html','/studio.css':'studio.css','/studio.js':'studio.js','/studio-content.js':'studio-content.js','/history-pictures.js':'history-pictures.js','/arena.html':'arena.html','/arena.js':'arena.js','/arena.css':'arena.css','/install-guide.js':'install-guide.js','/':'index.html','/index.html':'index.html','/style.css':'style.css','/app.js':'app.js','/economics-ui.js':'economics-ui.js','/print.js':'print.js','/Asuult_Import_Zagvar.xlsx':'Asuult_Import_Zagvar.xlsx','/EESH_5_Songolt_Zagvar.csv':'EESH_5_Songolt_Zagvar.csv','/Dasgal_Hargalzuulah_Nuhuh_Zagvar.csv':'Dasgal_Hargalzuulah_Nuhuh_Zagvar.csv','/Bloom_6_Tuvshin_Import_Zagvar.csv':'Bloom_6_Tuvshin_Import_Zagvar.csv','/manifest.webmanifest':'manifest.webmanifest','/icon.svg':'icon.svg','/icon-192.png':'icon-192.png','/icon-512.png':'icon-512.png','/apple-touch-icon.png':'apple-touch-icon.png','/sw.js':'sw.js','/robots.txt':'robots.txt','/sitemap.xml':'sitemap.xml','/privacy.html':'privacy.html','/eesh.html':'eesh.html','/10-angi.html':'10-angi.html'};
  Object.assign(allowedFiles,{'/learning.html':'learning.html','/learning.js':'learning.js','/learning.css':'learning.css','/blueprint-ui.js':'blueprint-ui.js','/blueprint-plan.js':'blueprint-plan.js'});
  const filename=allowedFiles[p];if(!filename){res.writeHead(404);res.end('404');return;}
  const type = filename.endsWith('.webmanifest')?'application/manifest+json; charset=utf-8':filename.endsWith('.svg')?'image/svg+xml':filename.endsWith('.png')?'image/png':filename.endsWith('.xlsx')?'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':filename.endsWith('.csv')?'text/csv; charset=utf-8':filename.endsWith('.xml')?'application/xml; charset=utf-8':filename.endsWith('.txt')?'text/plain; charset=utf-8':filename.endsWith('.css')?'text/css; charset=utf-8':filename.endsWith('.js')?'text/javascript; charset=utf-8':'text/html; charset=utf-8';
  const headers={'Content-Type':type,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",'Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Permissions-Policy':'camera=(), microphone=(), geolocation=()'};
  if(filename==='studio.html')headers['Content-Security-Policy']=headers['Content-Security-Policy'].replace("img-src 'self' data:","img-src 'self' data: https://upload.wikimedia.org");
  if(filename==='learning.html')headers['Content-Security-Policy'] += "; frame-src https://www.youtube-nocookie.com";
  const send=({data,etag})=>{headers.ETag=etag;headers['Cache-Control']=filename==='sw.js'?'no-cache':'public, max-age=0, must-revalidate';if(req.headers['if-none-match']===etag){res.writeHead(304,headers);return res.end()}res.writeHead(200,headers);res.end(req.method==='HEAD'?undefined:data)};
  const cached=staticCache.get(filename);if(cached)return send(cached);fs.readFile(path.join(PUB,filename),(err,data)=>{if(err)return fail(res,404,'Файл алга.');const entry={data,etag:'"'+crypto.createHash('sha256').update(data).digest('hex')+'"'};staticCache.set(filename,entry);send(entry)});
}
const arena=require('./arena').createArena({dataDir:DATA_DIR,loadDB,userFor,allowed,json,bodyJSON,throttle});
const pro=require('./pro').createPro({dataDir:DATA_DIR,loadDB,saveDB,userFor,json,readBinary,bodyJSON,throttle,allowed});
const pictureAdmin=require('./picture-admin').createPictureAdmin({dataDir:DATA_DIR,loadDB,saveDB,userFor,json,readBinary,throttle});
const server = http.createServer(async (req,res)=>{
  let pathname;
  try {pathname=new URL(req.url,'http://local').pathname;} catch {return fail(res,400,'Буруу URL');}
  if(!pathname.startsWith('/api/')) {if(req.method!=='GET'&&req.method!=='HEAD')return fail(res,405,'Зөвшөөрөгдөхгүй.');return serveFile(req,res,pathname);}
  try {
    if(!['GET','POST','PATCH','DELETE'].includes(req.method))return fail(res,405,'Зөвшөөрөгдөхгүй.');
    // Browser-only same-origin JSON writes. Cross-origin form posting is rejected.
    if(req.method!=='GET') {
      const origin=req.headers.origin;
      if(origin && origin!==`http://${req.headers.host}` && origin!==`https://${req.headers.host}`)return fail(res,403,'Өөр сайтаас хүсэлт илгээх боломжгүй.');
      if(!((pathname==='/api/knowledge/files'||pathname==='/api/admin/quizzes/import-preview') && req.method==='POST') && !(req.headers['content-type']||'').startsWith('application/json'))return fail(res,415,'JSON хүсэлт илгээнэ үү.');
    }
    if(pathname.startsWith('/api/pro/'))return await pro.handle(req,res,pathname);
    if(pathname.startsWith('/api/pictures/'))return await pictureAdmin.handle(req,res,pathname);
    if(pathname.startsWith('/api/arena/'))return await arena.handle(req,res,pathname);
    const db=loadDB();
    if(pathname==='/api/health'&&req.method==='GET')return json(res,200,{ok:true});
    if(pathname==='/api/public/config'&&req.method==='GET')return json(res,200,{emailVerificationEnabled:VERIFY_EMAIL,passwordResetEnabled:MAIL_READY});
    if(pathname==='/api/demo/start'&&req.method==='POST'){
      if(!throttle(req,'demo',25,60*60*1000))return fail(res,429,'Демо сорилын хүсэлт хэт олон байна.');
      const sample=createDemoSample(db);
      const id=crypto.randomUUID(),user=userFor(req,db);
      demos.set(id,{sample,userId:user?.id||null,startedAt:Date.now(),expires:Date.now()+30*60*1000});
      if(demos.size>500)for(const [k,v] of demos)if(v.expires<Date.now())demos.delete(k);
      return json(res,200,{id,questions:sample.map(q=>{
        const common={type:q.type,category:q.category,question:q.question,points:q.points,bloomLevel:q.bloomLevel||'unclassified'};
        if(q.type==='single')return {...common,options:q.options};
        if(q.type==='matching')return {...common,leftItems:q.pairs.map(p=>p.left),rightChoices:q.rightChoices};
        return common;
      }),expiresInSeconds:1800});
    }
    if(pathname==='/api/demo/submit'&&req.method==='POST'){
      if(!throttle(req,'demo',25,60*60*1000))return fail(res,429,'Демо хүсэлт хэт олон байна.');
      const b=await bodyJSON(req),demo=demos.get(b.id);
      if(!demo||Date.now()>demo.expires)return fail(res,400,'Демо сорилын хугацаа дууссан. Шинээр эхлүүлээрэй.');
      const sample=demo.sample;
      if(!Array.isArray(b.answers)||b.answers.length!==sample.length||b.answers.some((a,i)=>!validDemoAnswer(sample[i],a)))return fail(res,400,'Хариултын өгөгдөл буруу эсвэл харгалзуулах сонголт давхардсан байна.');
      demos.delete(b.id); // single use; never check a second submission
      const review=sample.map((q,i)=>evaluateDemoAnswer(q,b.answers[i]));
      const correct=review.filter(x=>x.correct).length,maxPoints=sample.reduce((n,q)=>n+q.points,0);
      const earnedPoints=Math.round(review.reduce((n,r)=>n+r.earnedPoints,0)*100)/100;
      const current=userFor(req,db);
      const saved=Boolean(current && demo.userId===current.id);
      if(saved){
        const byCategory={},mistakes=[];
        review.forEach((r,i)=>{
          const q=sample[i],c=q.category;
          byCategory[c]??={correct:0,total:0,earnedPoints:0,maxPoints:0};
          byCategory[c].total++;byCategory[c].maxPoints+=q.points;byCategory[c].earnedPoints+=r.earnedPoints;if(r.correct)byCategory[c].correct++;
          if(!r.correct)mistakes.push({number:i+1,category:c,question:q.question,yourAnswer:r.yourAnswer,correctAnswer:r.correctAnswer,points:q.points,explanation:q.explanation});
        });
        markMetric(db,'demoCompleted');db.results.push({id:crypto.randomUUID(),userId:current.id,quizId:'free-demo',quizTitle:'Үнэгүй холимог 10 даалгавар',quizKind:'demo',correct,total:10,earnedPoints,maxPoints,mistakes,byCategory,durationSeconds:Math.round((Date.now()-demo.startedAt)/1000),date:new Date().toISOString()});
        saveDB(db);
      }
      return json(res,200,{correct,total:10,earnedPoints,maxPoints,saved,review});
    }
    if(pathname==='/api/verify-email'&&req.method==='POST'){
      if(!throttle(req,'verify',15,60*60*1000))return fail(res,429,'Хэт олон хүсэлт. Дараа дахин оролдоорой.');
      const b=await bodyJSON(req),code=safe(b.token,160);
      if(!/^[a-f0-9]{64}$/.test(code))return fail(res,400,'Баталгаажуулах холбоос буруу.');
      const hashed=crypto.createHash('sha256').update(code).digest('hex');
      const candidate=db.users.find(u=>u.emailVerifyHash===hashed && u.emailVerifyExpires>Date.now());
      if(!candidate)return fail(res,400,'Баталгаажуулах холбоос хүчингүй эсвэл хугацаа дууссан.');
      candidate.emailVerified=true;delete candidate.emailVerifyHash;delete candidate.emailVerifyExpires;saveDB(db);
      return json(res,200,{message:'Имэйл хаяг баталгаажлаа. Одоо нэвтэрнэ үү.'});
    }
    if(pathname==='/api/verify-email/resend'&&req.method==='POST'){
      if(!VERIFY_EMAIL)return fail(res,400,'Имэйл баталгаажуулалт идэвхгүй.');
      if(!throttle(req,'resend',3,60*60*1000))return fail(res,429,'Нэг цагт гурав хүртэл удаа хүсэлт илгээж болно.');
      const b=await bodyJSON(req),email=safe(b.email,254).toLowerCase(),u=db.users.find(x=>emailFor(x)===email);
      // Generic reply prevents disclosing registered emails.
      if(u && u.verificationRequired===true && u.emailVerified!==true){
        const code=crypto.randomBytes(32).toString('hex');await sendVerificationEmail(email,code);
        u.emailVerifyHash=crypto.createHash('sha256').update(code).digest('hex');u.emailVerifyExpires=Date.now()+24*3600*1000;saveDB(db);
      }
      return json(res,200,{message:'Бүртгэлтэй, баталгаажаагүй хаяг бол шинэ холбоос илгээлээ.'});
    }
    // One-time, SHA-256 hashed reset token; generic response prevents email enumeration.
    if(pathname==='/api/password/forgot'&&req.method==='POST'){
      if(!MAIL_READY)return fail(res,503,'Нууц үг сэргээх имэйл үйлчилгээ тохируулагдаагүй.');
      if(!throttle(req,'reset-request',4,60*60*1000))return fail(res,429,'Хэт олон хүсэлт.');
      const b=await bodyJSON(req),email=safe(b.email,254).toLowerCase();
      if(!validEmail(email))return fail(res,400,'Имэйл хаяг буруу байна.');
      const user=db.users.find(x=>emailFor(x)===email);
      if(user){
        const code=crypto.randomBytes(32).toString('hex');
        try{await sendPasswordResetEmail(email,code);
          const latest=loadDB(),actual=latest.users.find(x=>x.id===user.id);
          if(actual){actual.passwordResetHash=hashedToken(code);actual.passwordResetExpires=Date.now()+30*60*1000;saveDB(latest)}
        }catch(err){console.error('Password reset delivery failed:',err.message)}
      }
      return json(res,200,{message:'Хэрэв энэ хаяг бүртгэлтэй бол 30 минут хүчинтэй сэргээх холбоос илгээлээ.'});
    }
    if(pathname==='/api/password/reset'&&req.method==='POST'){
      if(!throttle(req,'reset-confirm',8,60*60*1000))return fail(res,429,'Хэт олон хүсэлт.');
      const b=await bodyJSON(req);
      if(typeof b.token!=='string'||!(/^[a-f0-9]{64}$/).test(b.token)||typeof b.password!=='string'||b.password.length<12||b.password.length>128)
        return fail(res,400,'Холбоос эсвэл шинэ нууц үг буруу (12–128 тэмдэгт).');
      const user=db.users.find(x=>x.passwordResetHash===hashedToken(b.token)&&x.passwordResetExpires>Date.now());
      if(!user)return fail(res,400,'Сэргээх холбоос хугацаа дууссан эсвэл ашиглагдсан байна.');
      user.password=hashPass(b.password);delete user.passwordResetHash;delete user.passwordResetExpires;
      saveDB(db);for(const [key,item] of sessions)if(item.uid===user.id)sessions.delete(key);persistSessions();
      return json(res,200,{message:'Нууц үг солигдлоо. Шинэ нууц үгээр нэвтэрнэ үү.'});
    }
    const urlParams=new URL(req.url,'http://local').searchParams;
    if(pathname==='/api/me'&&req.method==='GET')return json(res,200,{user:publicUser(userFor(req,db))});
    if(pathname==='/api/register'&&req.method==='POST') {
      if(!throttle(req,'register',8,60*60*1000))return fail(res,429,'Бүртгэлийн хүсэлт хэт олон байна. Дараа дахин оролдоорой.');
      const b=await bodyJSON(req),full=safe(b.full,80),email=safe(b.email,254).toLowerCase(),password=b.password,role=b.role;
      if(full.length<2 || !validEmail(email) || typeof password!=='string' || password.length<8 || password.length>128 || !['teacher','student'].includes(role))return fail(res,400,'Нэр, имэйл, нууц үг, хэрэглэгчийн төрлөө зөв оруулна уу.');
      if(db.users.some(u=>emailFor(u)===email))return fail(res,409,'Энэ имэйл хаягаар бүртгэл үүссэн байна.');
      const u={id:crypto.randomUUID(),full,username:email,email,role,password:hashPass(password),access:{...PERM},createdBy:null,createdAt:new Date().toISOString(),emailVerified:false,verificationRequired:VERIFY_EMAIL};
      if(VERIFY_EMAIL){
        const code=crypto.randomBytes(32).toString('hex');
        await sendVerificationEmail(email,code);
        u.emailVerifyHash=crypto.createHash('sha256').update(code).digest('hex');u.emailVerifyExpires=Date.now()+24*3600*1000;
      }
      // Re-load after asynchronous email delivery so a concurrent update is not overwritten.
      const latest=loadDB();if(latest.users.some(existing=>emailFor(existing)===email))return fail(res,409,'Энэ имэйл бүртгэлтэй байна.');
      latest.users.push(u);markMetric(latest,'registration');saveDB(latest);
      return json(res,201,{message:VERIFY_EMAIL?'Бүртгэл үүслээ. Имэйл рүү очсон холбоосоор 24 цагийн дотор баталгаажуулна уу.':'Бүртгэл амжилттай. Админы зөвшөөрөл хүлээнэ.',user:publicUser(u)});
    }
    if(pathname==='/api/login'&&req.method==='POST') {
      const b=await bodyJSON(req);const identity=safe(b.email||b.username,254).toLowerCase();
      // Only accounts from older versions may use their former username temporarily.
      const u=db.users.find(x=>emailFor(x)===identity || (!emailFor(x) && x.username===identity));
      // Basic per-identity throttling; production deployments should add robust rate limits.
      const key=identity || '?';
      const now=Date.now();
      let gate=loginFailures.get(key);
      if(gate && now-gate.start>LOGIN_WINDOW_MS){loginFailures.delete(key);gate=null;}
      if(gate && gate.count>=LOGIN_MAX_FAILURES)return fail(res,429,'Олон удаа буруу оролдлоо. 15 минутын дараа дахин оролдоно уу.');
      if(!u || typeof b.password!=='string'||!verifyPass(b.password,u.password)){
        if(!gate)gate={start:now,count:0};
        gate.count++;loginFailures.set(key,gate);
        return fail(res,401,'Имэйл хаяг эсвэл нууц үг буруу байна.');
      }
      loginFailures.delete(key);
      if(u.verificationRequired===true && !u.emailVerified)return fail(res,403,'Имэйлээ баталгаажуулсны дараа нэвтэрнэ үү.');
      const token=crypto.randomBytes(32).toString('hex');sessions.set(hashedToken(token),{uid:u.id,expires:Date.now()+12*3600*1000});persistSessions();
      return json(res,200,{user:publicUser(u)},setCookie(token,43200,req));
    }
    if(pathname==='/api/logout'&&req.method==='POST') {sessions.delete(hashedToken(getToken(req)));persistSessions();return json(res,200,{ok:true},setCookie('',0,req));}
    const me=needUser(req,res,db);if(!me)return;
    if(pathname==='/api/blueprint/catalog' || pathname==='/api/blueprint/export' || pathname==='/api/blueprint/import' || pathname==='/api/blueprint/preview'){
      const input=req.method==='POST'?await bodyJSON(req):null;
      const current=loadDB(), user=userFor(req,current);
      if(!user || !(isContentAdmin(user) || user.role==='teacher' && allowed(user,'test')))
        return fail(res,403,'Тестийн эрхтэй багш эсвэл админаар нэвтэрнэ үү.');
      if(pathname.endsWith('/catalog') && req.method==='GET')
        return json(res,200,{bank:blueprint.bankFor(current,user).map(blueprint.metadata),preset:blueprint.preset,title:blueprint.titleXI});
      if(pathname.endsWith('/preview') && req.method==='POST')
        return json(res,200,blueprint.preview(current,user,input));
      if(pathname.endsWith('/import') && req.method==='POST')
        return json(res,200,{rows:blueprint.parseRows(input)});
      if(pathname.endsWith('/export') && req.method==='POST'){
        const doc=await blueprint.runExport(current,user,input,DATA_DIR);
        res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'Content-Disposition':'attachment; filename="NiigemLab_'+input.kind+'.docx"','Cache-Control':'private, no-store'});
        return res.end(doc);
      }
      return fail(res,405,'Хүсэлтийн арга буруу.');
    }
    if(pathname==='/api/learning/videos'&&req.method==='GET')return json(res,200,{videos:db.learningVideos||[],admin:isContentAdmin(me),canDelete:me.role==='admin'});
    if(pathname==='/api/learning/videos'&&req.method==='POST'){
      if(!isContentAdmin(me))return fail(res,403,'Админы эрх шаардлагатай.');
      const b=await bodyJSON(req),title=safe(b.title,150),category=safe(b.category,80),description=safe(b.description,500);let u,id;
      try{u=new URL(b.url);if(u.protocol!=='https:')throw Error();if(['youtube.com','www.youtube.com','m.youtube.com'].includes(u.hostname)&&u.pathname==='/watch')id=u.searchParams.get('v');else if(['youtube.com','www.youtube.com','m.youtube.com'].includes(u.hostname)&&/^\/(shorts|embed)\//.test(u.pathname))id=u.pathname.split('/')[2];else if(u.hostname==='youtu.be')id=u.pathname.slice(1)}catch{}
      if(title.length<3||!chapters.includes(category)||!id||! /^[a-zA-Z0-9_-]{11}$/.test(id))return fail(res,400,'Нэр, бүлэг болон зөв YouTube холбоос оруулна уу.');
      db.learningVideos=Array.isArray(db.learningVideos)?db.learningVideos:[];
      if(db.learningVideos.length>=500)return fail(res,400,'Бичлэгийн дээд хязгаарт хүрлээ.');
      const video={id:crypto.randomUUID(),title,category,description,videoId:id,createdAt:new Date().toISOString()};db.learningVideos.unshift(video);saveDB(db);return json(res,201,{video});
    }
    const videoMatch=pathname.match(/^\/api\/learning\/videos\/([a-f0-9-]{36})$/);
    if(videoMatch&&req.method==='DELETE'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн үндсэн админ устгана.');
      const list=db.learningVideos||[],index=list.findIndex(v=>v.id===videoMatch[1]);if(index<0)return fail(res,404,'Бичлэг олдсонгүй.');
      list.splice(index,1);db.learningVideos=list;saveDB(db);return json(res,200,{ok:true});
    }
    if(pathname==='/api/learning/questions'&&req.method==='GET'){
      if(!allowed(me,'test'))return fail(res,403,'Тест ажиллах эрх шаардлагатай.');
      const id=new URL(req.url,'http://local').searchParams.get('quizId'),quiz=(db.quizzes||[]).find(q=>q.id===id&&q.published);
      if(!quiz)return fail(res,404,'Нийтэлсэн тест олдсонгүй.');
      const items=quizSnapshots(quiz.questions).map((q,index)=>{const item={index,type:q.type||'single',question:q.question,category:q.category,points:q.points,...(q.imageId?{image:'/api/pro/image/'+q.imageId}:{})};if(item.type==='single')item.options=q.options;else if(item.type==='matching'){item.leftItems=q.pairs.map(p=>p.left);item.rightChoices=q.rightChoices}return item});
      return json(res,200,{title:quiz.title,questions:items});
    }
    if(pathname==='/api/plan'&&req.method==='GET')return json(res,200,personalPlan(db,me));
    // Economic numerical exercises: answer keys never appear in the catalog.
    if(pathname==='/api/economics'&&req.method==='GET'){
      if(!allowed(me,'test'))return fail(res,403,'Тест ажиллах эрх шаардлагатай.');
      const items=economics.catalog(db,isContentAdmin(me));
      return json(res,200,{problems:items});
    }
    if(pathname==='/api/economics/history'&&req.method==='GET'){
      if(!allowed(me,'test'))return fail(res,403,'Тест ажиллах эрх шаардлагатай.');
      return json(res,200,{attempts:(db.economicsAttempts||[]).filter(a=>a.userId===me.id).slice(-100).reverse().map(({userId,...a})=>a)});
    }
    if(pathname==='/api/economics/submit'&&req.method==='POST'){
      if(!allowed(me,'test'))return fail(res,403,'Тест ажиллах эрх шаардлагатай.');
      if(!throttle(req,'economics-submit',60,3600000))return fail(res,429,'Хэт олон оролдлого. Дараа дахин оролдоно уу.');
      const b=await bodyJSON(req),item=economics.all(db).find(p=>p.id===b.id);
      if(!item||(item.published===false&&!isContentAdmin(me)))return fail(res,404,'Бодлого олдсонгүй.');
      let verdict;try{verdict=economics.grade(item,b.answer)}catch(e){return fail(res,400,e.message)}
      db.economicsAttempts=Array.isArray(db.economicsAttempts)?db.economicsAttempts:[];
      const record={id:crypto.randomUUID(),userId:me.id,problemId:item.id,title:item.title,answer:verdict.answer,correct:verdict.correct,points:verdict.correct?item.points:0,maxPoints:item.points,createdAt:new Date().toISOString()};
      db.economicsAttempts.push(record);
      // Keep bounded per-user attempt history in the volume database.
      if(db.economicsAttempts.length>30000)db.economicsAttempts=db.economicsAttempts.slice(-30000);
      saveDB(db);
      return json(res,200,{...record,userId:undefined,correctAnswer:item.answer,unit:item.unit,formula:item.formula,explanation:item.explanation,tolerance:item.tolerance});
    }
    if(pathname==='/api/economics'&&req.method==='POST'){
      if(!isContentAdmin(me))return fail(res,403,'Админы эрх шаардлагатай.');
      const b=await bodyJSON(req);let item;
      try{item=economics.validate(b)}catch(e){return fail(res,400,e.message)}
      db.economicsProblems=economics.all(db).map(x=>({...x}));
      db.economicsProblems.push({...item,id:crypto.randomUUID(),createdAt:new Date().toISOString()});saveDB(db);
      return json(res,201,{id:db.economicsProblems.at(-1).id});
    }
    const econMatch=pathname.match(/^\/api\/economics\/([a-f0-9-]{36})$/);
    if(econMatch&&['PATCH','DELETE'].includes(req.method)){
      if(!isContentAdmin(me))return fail(res,403,'Админы эрх шаардлагатай.');
      const list=economics.all(db).map(x=>({...x})),i=list.findIndex(x=>x.id===econMatch[1]);
      if(i<0)return fail(res,404,'Бодлого олдсонгүй.');
      if(req.method==='DELETE'){if(me.role!=='admin')return fail(res,403,'Зөвхөн үндсэн админ устгана.');list.splice(i,1)}
      else{const b=await bodyJSON(req);try{list[i]={...list[i],...economics.validate(b)}}catch(e){return fail(res,400,e.message)}}
      db.economicsProblems=list;saveDB(db);return json(res,200,{ok:true});
    }

    if(pathname==='/api/profile/goals'&&req.method==='PATCH'){const b=await bodyJSON(req);if(!Number.isInteger(b.dailyTarget)||b.dailyTarget<1||b.dailyTarget>10)return fail(res,400,'Өдрийн зорилт 1–10 сорил байна.');const target=db.users.find(x=>x.id===me.id);target.dailyTarget=b.dailyTarget;saveDB(db);return json(res,200,{dailyTarget:target.dailyTarget});}
    if(pathname==='/api/admin/item-statistics'&&req.method==='GET'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ асуултын чанарын статистик харна.');
      return json(res,200,{items:itemStatistics(db),note:'Хуучин оролдлогод асуулт тус бүрийн өгөгдөл байхгүй. 5-аас цөөн оролдлоготой асуултын сонголтын тархалтыг нуусан.'});
    }
    if(pathname==='/api/admin/operations'&&req.method==='GET'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ.');
      let remote=null;try{remote=JSON.parse(fs.readFileSync(path.join(DATA_DIR,'offsite-backup-status.json'),'utf8'))}catch{}
      const m=process.memoryUsage(),disk=fs.statSync(DB_FILE);
      return json(res,200,{uptimeSeconds:Math.round((Date.now()-SERVER_BOOT)/1000),memoryMB:Math.round(m.rss/1024/1024),databaseMB:Math.round(disk.size/1024/1024*100)/100,lastOffsite:remote?.date||null,offsiteConfigured:Boolean(offsiteConfig()),recentErrors:operationErrors.slice(-15).reverse(),counts:{users:db.users.length,results:db.results.length,classes:db.classes?.length||0,essays:db.essays?.length||0}});
    }
    // Free-form responses are explicitly reviewed by the owner teacher; never auto-graded.
    if(pathname==='/api/essays'&&req.method==='GET'){
      const list=(db.essays||[]).filter(e=>me.role==='admin'||e.teacherId===me.id||db.classes?.find(c=>c.id===e.classId)?.studentIds.includes(me.id));
      return json(res,200,{essays:list.map(e=>({id:e.id,classId:e.classId,title:e.title,prompt:e.prompt,rubric:e.rubric,dueAt:e.dueAt,maxPoints:e.maxPoints,canGrade:me.role==='admin'||e.teacherId===me.id,submission:(db.essaySubmissions||[]).filter(x=>x.essayId===e.id&&x.studentId===me.id).map(x=>({status:x.status,score:x.score,feedback:x.feedback,submittedAt:x.submittedAt}))[0]||null}))});
    }
    if(pathname==='/api/essays'&&req.method==='POST'){
      if(!['admin','teacher'].includes(me.role))return fail(res,403,'Зөвхөн багш задгай даалгавар үүсгэнэ.');
      const b=await bodyJSON(req),cls=db.classes?.find(c=>c.id===b.classId);
      if(!cls||(cls.teacherId!==me.id&&me.role!=='admin'))return fail(res,403,'Энэ ангид даалгавар үүсгэх эрхгүй.');
      if(typeof b.title!=='string'||b.title.trim().length<3||b.title.length>120||typeof b.prompt!=='string'||b.prompt.trim().length<20||b.prompt.length>4000)return fail(res,400,'Гарчиг эсвэл даалгаврын өгүүлбэр буруу.');
      if(!Array.isArray(b.rubric)||b.rubric.length<1||b.rubric.length>6||b.rubric.some(x=>!x||typeof x.label!=='string'||!x.label.trim()||x.label.length>140||!Number.isInteger(x.points)||x.points<1||x.points>20))return fail(res,400,'Үнэлгээний шалгуурын мэдээлэл буруу.');
      const maxPoints=b.rubric.reduce((n,x)=>n+x.points,0);
      if(maxPoints>100||typeof b.dueAt!=='string'||!Number.isFinite(Date.parse(b.dueAt))||Date.parse(b.dueAt)<Date.now()||Date.parse(b.dueAt)>Date.now()+366*86400000)return fail(res,400,'Оноо болон дуусах хугацааг шалгана уу.');
      const item={id:crypto.randomUUID(),classId:cls.id,teacherId:me.role==='admin'?cls.teacherId:me.id,title:b.title.trim(),prompt:b.prompt.trim(),rubric:b.rubric.map(r=>({label:r.label.trim(),points:r.points})),maxPoints,dueAt:new Date(b.dueAt).toISOString(),createdAt:new Date().toISOString()};db.essays??=[];db.essays.push(item);saveDB(db);return json(res,201,{essay:item});
    }
    const essayMatch=pathname.match(/^\/api\/essays\/([a-f\d-]{36})\/(submit|submissions)$/);
    if(essayMatch){
      const item=db.essays?.find(e=>e.id===essayMatch[1]);const cls=db.classes?.find(c=>c.id===item?.classId);
      if(!item||!cls)return fail(res,404,'Даалгавар олдсонгүй.');
      const owner=me.role==='admin'||item.teacherId===me.id;
      if(essayMatch[2]==='submit'&&req.method==='POST'){
        if(me.role!=='student'||!cls.studentIds.includes(me.id)||Date.now()>Date.parse(item.dueAt))return fail(res,403,'Илгээх эрхгүй эсвэл хугацаа дууссан.');
        const b=await bodyJSON(req);if(typeof b.answer!=='string'||b.answer.trim().length<30||b.answer.length>6000)return fail(res,400,'30–6000 тэмдэгттэй хариулт бичнэ үү.');
        db.essaySubmissions??=[];let existing=db.essaySubmissions.find(x=>x.essayId===item.id&&x.studentId===me.id);
        if(existing?.status==='graded')return fail(res,409,'Багшийн үнэлсэн хариултыг өөрчлөх боломжгүй.');
        if(existing){existing.answer=b.answer.trim();existing.submittedAt=new Date().toISOString();existing.status='submitted'}
        else{existing={essayId:item.id,studentId:me.id,answer:b.answer.trim(),status:'submitted',score:null,feedback:'',submittedAt:new Date().toISOString()};db.essaySubmissions.push(existing)}
        saveDB(db);return json(res,200,{ok:true,status:existing.status});
      }
      if(essayMatch[2]==='submissions'&&req.method==='GET'){
        if(!owner)return fail(res,403,'Бусдын хариултыг харах эрхгүй.');
        return json(res,200,{essay:{title:item.title,maxPoints:item.maxPoints,rubric:item.rubric},submissions:(db.essaySubmissions||[]).filter(x=>x.essayId===item.id).map(x=>({...x,studentName:db.users.find(u=>u.id===x.studentId)?.full||'Сурагч'}))});
      }
    }
    const essayGrade=pathname.match(/^\/api\/essays\/([a-f\d-]{36})\/grade\/([a-f\d-]{36})$/);
    if(essayGrade&&req.method==='PATCH'){
      const item=db.essays?.find(e=>e.id===essayGrade[1]);if(!item||(me.role!=='admin'&&item.teacherId!==me.id))return fail(res,403,'Үнэлгээ өгөх эрхгүй.');
      const sub=db.essaySubmissions?.find(x=>x.essayId===item.id&&x.studentId===essayGrade[2]);if(!sub)return fail(res,404,'Сурагчийн хариулт олдсонгүй.');
      const b=await bodyJSON(req);
      if(!Array.isArray(b.rubricScores)||b.rubricScores.length!==item.rubric.length||b.rubricScores.some((n,i)=>!Number.isInteger(n)||n<0||n>item.rubric[i].points)||typeof b.feedback!=='string'||b.feedback.length>1500)return fail(res,400,'Шалгуурын оноо/тайлбар буруу.');
      sub.rubricScores=b.rubricScores;sub.score=b.rubricScores.reduce((n,x)=>n+x,0);sub.feedback=b.feedback.trim();sub.gradedAt=new Date().toISOString();sub.status='graded';sub.gradedBy=me.id;saveDB(db);return json(res,200,{ok:true,score:sub.score,maxPoints:item.maxPoints});
    }
    if(pathname==='/api/admin/backup/status'&&req.method==='GET'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ.');
      let last=null;try{last=JSON.parse(fs.readFileSync(path.join(DATA_DIR,'offsite-backup-status.json'),'utf8'))}catch{}
      return json(res,200,{enabled:Boolean(offsiteConfig()),lastSuccess:last?.date||null,objectKey:last?.objectKey||null});
    }
    if(pathname==='/api/admin/backup/offsite'&&req.method==='POST'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ.');
      if(!throttle(req,'offsite',2,15*60*1000))return fail(res,429,'Олон дахин нөөцлөх хүсэлт илгээлээ.');
      const result=await backupOffsite(DATA_DIR);
      return json(res,200,{ok:true,objectKey:result.objectKey,bytes:result.bytes});
    }
    if(pathname==='/api/admin/analytics'&&req.method==='GET'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ.');
      return json(res,200,{daily:Object.entries(db.analytics||{}).sort(([a],[b])=>b.localeCompare(a)).slice(0,30).map(([day,counts])=>({day,...counts})),counts:{users:db.users.length,quizzes:db.quizzes?.length||0,results:db.results.length,classes:db.classes?.length||0}});
    }
    if(pathname==='/api/admin/quality'&&req.method==='GET'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ.');
      const all=(db.quizzes||[]).flatMap(q=>q.questions.map((question,index)=>({quizId:q.id,quizTitle:q.title,index,question:question.question,sourceRef:question.sourceRef||'',bloomLevel:question.bloomLevel||'unclassified',status:question.reviewStatus||'pending',published:q.published})));
      return json(res,200,{total:all.length,approved:all.filter(q=>q.status==='approved').length,unclassified:all.filter(q=>q.bloomLevel==='unclassified').length,missingSource:all.filter(q=>!q.sourceRef).length,pending:all.filter(q=>q.status!=='approved')});
    }
    if(pathname==='/api/questions/report'&&req.method==='POST'){
      if(!throttle(req,'question-report',8,60*60*1000))return fail(res,429,'Нэг цагт 8 хүртэл асуудал мэдээлнэ.');
      const b=await bodyJSON(req),quiz=db.quizzes?.find(q=>q.id===b.quizId),q=quiz?.questions?.[b.index];
      if(!quiz||!quiz.published||!Number.isInteger(b.index)||b.index<0||b.index>=quiz.questions.length)return fail(res,400,'Асуулт олдсонгүй.');
      if(b.question!==undefined&&b.question!==q.question)return fail(res,409,'Энэ асуулт өөрчлөгдсөн байна.');
      if(!['wrong-answer','ambiguous','typo','explanation','other'].includes(b.reason)||typeof b.comment!=='string'||b.comment.length>500)return fail(res,400,'Тайлбар эсвэл асуудлын төрөл буруу.');
      db.questionReports??=[];
      db.questionReports.push({id:crypto.randomUUID(),userId:me.id,quizId:quiz.id,quizTitle:quiz.title,index:b.index,question:q.question,reason:b.reason,comment:b.comment.trim(),status:'open',createdAt:new Date().toISOString()});
      saveDB(db);return json(res,201,{ok:true,message:'Асуултын асуудлыг админд илгээлээ.'});
    }
    if(pathname==='/api/admin/questions/reports'&&req.method==='GET'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ.');
      return json(res,200,{reports:(db.questionReports||[]).slice(-300).reverse().map(r=>({...r,reporter:db.users.find(u=>u.id===r.userId)?.full||'Устгагдсан'}))});
    }
    const resolveMatch=pathname.match(/^\/api\/admin\/questions\/reports\/([a-f\d-]{36})$/);
    if(resolveMatch&&req.method==='PATCH'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ.');
      const b=await bodyJSON(req),item=db.questionReports?.find(x=>x.id===resolveMatch[1]);
      if(!item||!['open','resolved','dismissed'].includes(b.status))return fail(res,400,'Хүсэлтийн мэдээлэл буруу.');
      item.status=b.status;item.resolvedAt=new Date().toISOString();saveDB(db);return json(res,200,{ok:true});
    }
    if(pathname==='/api/review'&&req.method==='GET'){
      const items=(db.reviewQueue||[]).filter(r=>r.userId===me.id&&findReviewQuestion(db,r)).sort((a,b)=>a.dueAt.localeCompare(b.dueAt));
      return json(res,200,{total:items.length,due:items.filter(x=>Date.parse(x.dueAt)<=Date.now()).length,topics:[...new Set(items.map(x=>x.category))],nextDue:items[0]?.dueAt||null});
    }
    if(pathname==='/api/review/start'&&req.method==='POST'){
      if(!allowed(me,'test'))return fail(res,403,'Бүрэн сорилын эрх шаардлагатай. Үнэгүй демо нээлттэй.');
      const items=(db.reviewQueue||[]).filter(r=>r.userId===me.id&&findReviewQuestion(db,r)).filter(x=>Date.parse(x.dueAt)<=Date.now()).sort((a,b)=>a.dueAt.localeCompare(b.dueAt)).slice(0,10);
      if(!items.length)return fail(res,404,'Давтах шаардлагатай алдсан асуулт одоогоор алга.');
      const snapshot=quizSnapshots(items.map(x=>findReviewQuestion(db,x).question));
      const id=crypto.randomUUID(),deadline=Date.now()+30*60*1000;
      saveAttempt(id,{userId:me.id,deadline,startedAt:Date.now(),quizId:'review',quizTitle:'Алдаандаа суурилсан давтлага',quizKind:'review',originRefs:items.map(x=>({quizId:x.quizId,index:x.index})),questions:snapshot});
      return json(res,200,{attemptId:id,quizTitle:'Алдаандаа суурилсан давтлага',deadline,maxPoints:snapshot.reduce((n,q)=>n+q.points,0),questions:snapshot.map((q,i)=>({...(q.imageId?{image:'/api/pro/image/'+q.imageId}:{}),id:i+1,type:q.type,category:q.category,question:q.question,points:q.points,bloomLevel:q.bloomLevel||'unclassified',...(q.type==='single'?{options:q.options}:q.type==='matching'?{leftItems:q.pairs.map(p=>p.left),rightChoices:q.rightChoices}:{})}))});
    }
    // Багшийн цахим анги: оролцогч өөрөө кодоор элснэ. Даалгаврын үр дүн зөвхөн тухайн ангид харагдана.
    if(pathname==='/api/classes/catalog'&&req.method==='GET'){
      if(me.role!=='teacher'&&me.role!=='admin')return fail(res,403,'Зөвхөн багш.');
      return json(res,200,{quizzes:(db.quizzes||[]).filter(q=>q.published).map(quizPublic)});
    }
    if(pathname==='/api/classes'&&req.method==='GET'){
      const classes=(db.classes||[]).filter(c=>me.role==='admin'||me.role==='teacher'&&c.teacherId===me.id||me.role==='student'&&c.studentIds.includes(me.id));
      return json(res,200,{classes:classes.map(c=>({id:c.id,name:c.name,code:me.role==='student'?null:c.code,studentCount:c.studentIds.length,assignmentCount:c.assignments.length}))});
    }
    if(pathname==='/api/classes'&&req.method==='POST'){
      if(me.role!=='teacher'&&me.role!=='admin')return fail(res,403,'Зөвхөн багш анги үүсгэнэ.');
      if(!throttle(req,'create-class',10,60*60*1000))return fail(res,429,'Олон анги үүсгэх боломжгүй.');
      const b=await bodyJSON(req),name=safe(b.name,80);
      if(name.length<3||typeof b.name!=='string'||b.name.length>80)return fail(res,400,'Ангийн нэр 3–80 тэмдэгт байна.');
      const chars='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';let code;
      do{code=Array.from({length:8},()=>chars[crypto.randomInt(chars.length)]).join('')}while(db.classes?.some(c=>c.code===code));
      db.classes??=[];
      const item={id:crypto.randomUUID(),name,code,teacherId:me.id,studentIds:[],assignments:[],createdAt:new Date().toISOString()};db.classes.push(item);saveDB(db);
      return json(res,201,{id:item.id,code:item.code,name:item.name});
    }
    if(pathname==='/api/classes/join'&&req.method==='POST'){
      if(me.role!=='student')return fail(res,403,'Зөвхөн сурагч элсэх боломжтой.');
      if(!throttle(req,'join-class',12,60*60*1000))return fail(res,429,'Дахин оролдоорой.');
      const b=await bodyJSON(req),code=safe(b.code,12).toUpperCase(),item=db.classes?.find(c=>c.code===code);
      if(!item)return fail(res,404,'Ангийн код олдсонгүй.');
      if(!item.studentIds.includes(me.id)){item.studentIds.push(me.id);markMetric(db,'classJoined');saveDB(db)}
      return json(res,200,{id:item.id,name:item.name});
    }
    const classMatch=pathname.match(/^\/api\/classes\/([a-f\d-]{36})$/);
    if(classMatch&&req.method==='GET'){
      const item=db.classes?.find(c=>c.id===classMatch[1]);
      if(!item||!(me.role==='admin'||item.teacherId===me.id||item.studentIds.includes(me.id)))return fail(res,403,'Энэ ангийг харах эрхгүй.');
      const owner=me.role==='admin'||item.teacherId===me.id;
      return json(res,200,{classroom:{id:item.id,name:item.name,code:owner?item.code:null,students:owner?item.studentIds.map(id=>{const u=db.users.find(x=>x.id===id);return u?{id:u.id,full:u.full}:null}).filter(Boolean):[],assignments:item.assignments.map(a=>({id:a.id,quizId:a.quizId,quizTitle:db.quizzes?.find(q=>q.id===a.quizId)?.title||'Устгагдсан тест',dueAt:a.dueAt,createdAt:a.createdAt,submissions:owner?item.studentIds.map(id=>{const user=db.users.find(x=>x.id===id);const r=db.results.filter(x=>x.userId===id&&x.assignmentId===a.id).sort((x,y)=>y.date.localeCompare(x.date))[0];return {userId:id,full:user?.full||'Сурагч',score:r?scorePercent(r):null,submittedAt:r?.date||null}}):undefined}))}});
    }
    const assignMatch=pathname.match(/^\/api\/classes\/([a-f\d-]{36})\/assign$/);
    if(assignMatch&&req.method==='POST'){
      const item=db.classes?.find(c=>c.id===assignMatch[1]);
      if(!item||!(item.teacherId===me.id||me.role==='admin'))return fail(res,403,'Анги удирдах эрхгүй.');
      const b=await bodyJSON(req),quiz=db.quizzes?.find(q=>q.id===b.quizId&&q.published);
      if(!quiz||typeof b.dueAt!=='string'||!Number.isFinite(Date.parse(b.dueAt))||Date.parse(b.dueAt)<Date.now()||Date.parse(b.dueAt)>Date.now()+366*86400000)return fail(res,400,'Нийтэлсэн тест болон ирээдүйн хугацаа сонгоно уу.');
      const a={id:crypto.randomUUID(),quizId:quiz.id,dueAt:new Date(b.dueAt).toISOString(),createdAt:new Date().toISOString()};item.assignments.push(a);saveDB(db);
      return json(res,201,{assignment:a});
    }
    if(pathname==='/api/profile/password'&&req.method==='PATCH') {
      const b=await bodyJSON(req);
      if(typeof b.currentPassword!=='string'||!verifyPass(b.currentPassword,me.password))return fail(res,403,'Одоогийн нууц үг буруу байна.');
      if(typeof b.newPassword!=='string'||b.newPassword.length<12||b.newPassword.length>128)return fail(res,400,'Шинэ нууц үг 12-128 тэмдэгттэй байх ёстой.');
      if(b.currentPassword===b.newPassword)return fail(res,400,'Өмнөхөөс өөр нууц үг сонгоно уу.');
      me.password=hashPass(b.newPassword);saveDB(db);
      for(const [token,session] of sessions)if(session.uid===me.id)sessions.delete(token);persistSessions();
      return json(res,200,{ok:true,message:'Нууц үг шинэчлэгдсэн. Дахин нэвтэрнэ үү.'},setCookie('',0,req));
    }
    if(pathname==='/api/profile/email'&&req.method==='PATCH') {
      if(emailFor(me))return fail(res,409,'Энэ бүртгэлд имэйл аль хэдийн холбогдсон байна.');
      const b=await bodyJSON(req),email=safe(b.email,254).toLowerCase();
      if(!validEmail(email)||typeof b.currentPassword!=='string'||!verifyPass(b.currentPassword,me.password))return fail(res,400,'Имэйл хаяг эсвэл одоогийн нууц үг буруу байна.');
      if(db.users.some(u=>u.id!==me.id&&emailFor(u)===email))return fail(res,409,'Энэ имэйл хаяг өөр бүртгэлтэй холбогдсон байна.');
      me.email=email;me.username=email;saveDB(db);
      return json(res,200,{user:publicUser(me)});
    }
    // Багш өөрийн харьяалалд шинэ сурагч бүртгэнэ. Багш ямар ч зөвшөөрөл олгох эрхгүй.
    if(pathname==='/api/teacher/students'&&req.method==='GET') {
      if(!teacherMayManage(me))return fail(res,403,'Админ сурагч нэмэх эрх олгоогүй байна.');
      return json(res,200,{students:db.users.filter(u=>u.role==='student'&&u.createdBy===me.id).map(publicUser)});
    }
    if(pathname==='/api/teacher/students'&&req.method==='POST') {
      if(!teacherMayManage(me))return fail(res,403,'Админ сурагч нэмэх эрх олгоогүй байна.');
      const b=await bodyJSON(req), full=safe(b.full,80), email=safe(b.email,254).toLowerCase(), password=b.password;
      if(full.length<2||!validEmail(email)||typeof password!=='string'||password.length<12||password.length>128)
        return fail(res,400,'Нэр, имэйл, 12–128 тэмдэгттэй түр нууц үг оруулна уу.');
      if(db.users.some(u=>emailFor(u)===email))return fail(res,409,'Энэ имэйл хаяг бүртгэлтэй байна. Админтай холбогдоно уу.');
      const student={id:crypto.randomUUID(),full,username:email,email,role:'student',password:hashPass(password),access:{...PERM},createdBy:me.id,createdAt:new Date().toISOString()};
      db.users.push(student);saveDB(db);
      return json(res,201,{message:'Сурагч бүртгэгдлээ. Тест болон мэдлэгийн сангийн эрхийг зөвхөн админ олгоно.',student:publicUser(student)});
    }
    // Test catalog: only approved members see published tests. Answers are never sent here.
    if(pathname==='/api/quizzes'&&req.method==='GET') {
      if(!allowed(me,'test'))return fail(res,403,'Тестийн эрхийг зөвхөн админ олгоно.');
      return json(res,200,{quizzes:(db.quizzes||[]).filter(q=>q.published||isContentAdmin(me)).map(quizPublic)});
    }
    // Bulk import is strictly admin-only and PREVIEW-ONLY; persistent writes still use existing validated quiz CRUD.
    if(pathname==='/api/admin/quizzes/import-preview'&&req.method==='POST') {
      if(!isContentAdmin(me))return fail(res,403,'Асуулт бөөнөөр импортлох эрх зөвхөн админд байна.');
      const format=urlParams.get('format');
      if(!['xlsx','csv','tsv','txt','pdf','docx'].includes(format))return fail(res,400,'PDF, DOCX, XLSX, CSV, TSV эсвэл TXT файл оруулна уу.');
      const limit=['pdf','docx'].includes(format)?8*1024*1024:2*1024*1024;
      const buf=await readBinary(req,limit);
      try{
        if(format==='pdf'&&!matchesSignature('.pdf',buf))return fail(res,400,'Файл жинхэнэ PDF биш байна.');
        if(format==='docx'&&!matchesSignature('.docx',buf))return fail(res,400,'Файл жинхэнэ DOCX биш байна.');
        return json(res,200,['pdf','docx'].includes(format)?await parseDocumentImport(buf,format):parseQuizImport(buf,format));
      }
      catch(err){return fail(res,400,err.message||'Асуултын файл уншихад алдаа гарлаа.');}
    }
    // Admin-only CRUD. Full question data (including answer keys) is never exposed to teachers/students.
    if(pathname==='/api/admin/backup/export'&&req.method==='GET'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ нөөц хуулбарыг татна.');
      const body=fs.readFileSync(DB_FILE);
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Content-Disposition':'attachment; filename="niigemlab-db-backup.json"','Cache-Control':'no-store, private','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
      return res.end(body);
    }
    if(pathname==='/api/admin/quiz-trash'&&req.method==='GET'){
      if(me.role!=='admin')return fail(res,403,'Үндсэн админы эрх шаардлагатай.');
      return json(res,200,{items:(db.quizTrash||[]).map(q=>({id:q.id,title:q.title,deletedAt:q.deletedAt}))});
    }
    if(pathname==='/api/admin/quiz-trash/restore'&&req.method==='POST'){
      const b=await bodyJSON(req),latest=loadDB();if(userFor(req,latest)?.role!=='admin')return fail(res,403,'Үндсэн админы эрх шаардлагатай.');
      const q=(latest.quizTrash||[]).find(q=>q.id===b.id);if(!q)return fail(res,404,'Тест олдсонгүй.');
      if(latest.quizzes.some(x=>x.id===q.id))return fail(res,409,'Ижил ID-тай тест байна.');
      const {deletedAt,...rest}=q;latest.quizzes.push({...rest,published:false,revision:(q.revision||1)+1,updatedAt:new Date().toISOString()});latest.quizTrash=latest.quizTrash.filter(x=>x.id!==q.id);saveDB(latest);return json(res,200,{ok:true});
    }
    if(pathname==='/api/admin/quizzes'&&req.method==='GET') {
      if(!isContentAdmin(me))return fail(res,403,'Зөвхөн админ тест удирдана.');
      const records=db.quizzes||[];
      return json(res,200,{quizzes:records.map(q=>({...q,resultCount:db.results.filter(r=>r.quizId===q.id).length}))});
    }
    if(pathname==='/api/admin/quizzes'&&req.method==='POST') {
      if(!isContentAdmin(me))return fail(res,403,'Зөвхөн админ тест нэмнэ.');
      const input=normalizeQuiz(await bodyJSON(req));
      const newest=loadDB();const now=new Date().toISOString();
      const quiz={id:crypto.randomUUID(),...input,createdAt:now,updatedAt:now,revision:1};
      newest.quizzes.push(quiz);saveDB(newest);
      return json(res,201,{quiz:quizPublic(quiz),message:'Шинэ тест нэмэгдлээ.'});
    }
    const adminQuizMatch=pathname.match(/^\/api\/admin\/quizzes\/([a-f\d-]{36})$/);
    if(adminQuizMatch&&['PATCH','DELETE'].includes(req.method)) {
      if(req.method==='DELETE'&&me.role!=='admin')return fail(res,403,'Тест устгах эрх зөвхөн үндсэн админд байна.');
      if(!isContentAdmin(me))return fail(res,403,'Зөвхөн админ тест засах, устгах эрхтэй.');
      const current=loadDB();const index=current.quizzes.findIndex(q=>q.id===adminQuizMatch[1]);
      if(index<0)return fail(res,404,'Тест олдсонгүй.');
      if(req.method==='DELETE'){
        const removed=current.quizzes.splice(index,1)[0];current.quizTrash=[...(current.quizTrash||[]),{...removed,deletedAt:new Date().toISOString()}];saveDB(current);
        // Completed results (with their original question/score snapshot) are deliberately retained.
        return json(res,200,{ok:true,message:`«${removed.title}» тестийг хогийн саванд шилжүүллээ. Өмнөх сурагчдын дүн хадгалагдсан.`});
      }
      const input=normalizeQuiz(await bodyJSON(req));
      const latest=loadDB();const idx=latest.quizzes.findIndex(q=>q.id===adminQuizMatch[1]);
      if(idx<0)return fail(res,404,'Тест аль хэдийн устсан байна.');
      latest.quizzes[idx]={...latest.quizzes[idx],...input,updatedAt:new Date().toISOString(),revision:(latest.quizzes[idx].revision||1)+1};
      if(latest.quizzes[idx].id===DEFAULT_QUIZ_ID&&input.questions.length===questions.length)latest.scoring=input.questions.map(q=>q.points);
      saveDB(latest);
      return json(res,200,{quiz:quizPublic(latest.quizzes[idx]),message:'Тестийн өөрчлөлт хадгалагдлаа. Эхэлсэн сорилд хуучин хувилбар үйлчилнэ.'});
    }
    // Нэг тестийн асуулт бүрийн оноог админ тохируулна. Хуучин DB-д нэг асуулт = нэг оноо.
    if(pathname==='/api/scoring'&&req.method==='GET') {
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ онооны тохиргоо үзнэ.');
      return json(res,200,{questions:questions.map((q,i)=>({number:i+1,category:q[0],question:q[1],points:validScoring(db)[i]})),maxPoints:validScoring(db).reduce((a,b)=>a+b,0)});
    }
    if(pathname==='/api/scoring'&&req.method==='PATCH') {
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ онооны тохиргоо өөрчилнө.');
      const b=await bodyJSON(req);
      if(!Array.isArray(b.points)||b.points.length!==questions.length||b.points.some(x=>!Number.isInteger(x)||x<1||x>20))return fail(res,400,'20 асуулт тус бүрд 1–20 бүхэл оноо онооно.');
      db.scoring=b.points;const defaultTest=db.quizzes?.find(q=>q.id===DEFAULT_QUIZ_ID);if(defaultTest&&defaultTest.questions.length===b.points.length){defaultTest.questions.forEach((q,i)=>q.points=b.points[i]);defaultTest.updatedAt=new Date().toISOString();defaultTest.revision=(defaultTest.revision||1)+1;}saveDB(db);
      return json(res,200,{ok:true,maxPoints:b.points.reduce((a,b)=>a+b,0),message:'Онооны тохиргоо хадгалагдлаа. Одоо эхлэх тестүүдэд үйлчилнэ.'});
    }
    if(pathname==='/api/members'&&req.method==='GET') {
      if(me.role==='admin')return json(res,200,{members:db.users.map(publicUser)});
      if(me.role==='assistant_admin')return json(res,200,{members:db.users.filter(u=>['student','teacher'].includes(u.role)).map(u=>({id:u.id,full:u.full,email:emailFor(u),role:u.role,access:{test:u.access?.test===true}}))});
      return fail(res,403,'Зөвхөн админ харах эрхтэй.');
    }
    // Түүхийн админ зөвхөн энгийн сурагч, багшийн тест ажиллах эрхийг өөрчилнө.
    // Бусад эрх (мэдлэгийн сан, багшийн сурагч удирдах эрх) ямар ч тохиолдолд өөрчлөгдөхгүй.
    const quizAccessMatch=pathname.match(/^\/api\/members\/([a-f\d-]+)\/test-access$/);
    if(quizAccessMatch&&req.method==='PATCH'){
      if(!isContentAdmin(me))return fail(res,403,'Тестийн эрх олгох админы зөвшөөрөл шаардлагатай.');
      const target=db.users.find(u=>u.id===quizAccessMatch[1]);
      if(!target||!['student','teacher'].includes(target.role))return fail(res,403,'Зөвхөн сурагч, багшийн тестийн эрхийг өөрчилж болно.');
      const body=await bodyJSON(req);
      if(typeof body.test!=='boolean'||Object.keys(body).some(key=>key!=='test'))return fail(res,400,'Зөвхөн test гэсэн үнэн эсвэл худал утга илгээнэ.');
      target.access={...PERM,...target.access,test:body.test};saveDB(db);
      return json(res,200,{member:me.role==='admin'?publicUser(target):{id:target.id,full:target.full,role:target.role,access:{test:target.access.test}},message:body.test?'Тестийн эрх олголоо.':'Тестийн эрхийг цуцаллаа.'});
    }
    const deputyMatch=pathname.match(/^\/api\/members\/([a-f\d-]+)\/assistant-admin$/);
    if(deputyMatch&&req.method==='PATCH'){
      if(me.role!=='admin')return fail(res,403,'Түүхийн админы эрхийг зөвхөн үндсэн админ өөрчилнө.');
      const target=db.users.find(u=>u.id===deputyMatch[1]);
      if(!target||target.role==='admin')return fail(res,404,'Хэрэглэгч олдсонгүй.');
      const b=await bodyJSON(req);
      if(typeof b.enabled!=='boolean')return fail(res,400,'enabled утга boolean байх ёстой.');
      if(b.enabled){
        if(target.role==='assistant_admin')return json(res,200,{member:publicUser(target)});
        if(!['teacher','student'].includes(target.role))return fail(res,400,'Багш эсвэл сурагчийн бүртгэлийг сонгоно уу.');
        if(db.users.some(u=>u.role==='assistant_admin'&&u.id!==target.id))return fail(res,409,'Нэг түүхийн админ аль хэдийн байна. Эхлээд одоогийн эрхийг цуцална уу.');
        target.previousRole=target.role;target.role='assistant_admin';
      }else{
        if(target.role!=='assistant_admin')return fail(res,400,'Түүхийн админ биш байна.');
        target.role=['teacher','student'].includes(target.previousRole)?target.previousRole:'teacher';
        delete target.previousRole;
      }
      saveDB(db);
      for(const [token,session] of sessions)if(session.uid===target.id)sessions.delete(token);
      persistSessions();
      return json(res,200,{member:publicUser(target),message:b.enabled?'Түүхийн админ томиллоо. Дахин нэвтэрнэ.':'Түүхийн админы эрхийг цуцаллаа. Дахин нэвтэрнэ.'});
    }
    const accessMatch=pathname.match(/^\/api\/members\/([a-f\d-]+)\/access$/);
    if(accessMatch&&req.method==='PATCH'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ эрх олгоно.');
      const u=db.users.find(x=>x.id===accessMatch[1]);if(!u||isContentAdmin(u))return fail(res,400,'Админы эрхийг энэ хэсэгт өөрчлөхгүй.');
      const b=await bodyJSON(req);if(typeof b.test!=='boolean'||typeof b.knowledge!=='boolean'||typeof b.manageStudents!=='boolean')return fail(res,400,'Бүх эрхийг үнэн эсвэл худал утгаар өгнө.');
      u.access={test:b.test,knowledge:b.knowledge,manageStudents:u.role==='teacher'?b.manageStudents:false};saveDB(db);return json(res,200,{member:publicUser(u)});
    }
    const removeMatch=pathname.match(/^\/api\/members\/([a-f\d-]+)$/);
    if(removeMatch&&req.method==='DELETE'){
      if(me.role!=='admin')return fail(res,403,'Зөвхөн админ хэрэглэгч хасна.');
      const idx=db.users.findIndex(u=>u.id===removeMatch[1]);
      if(idx<0)return fail(res,404,'Хэрэглэгч олдсонгүй.');
      if(isContentAdmin(db.users[idx]))return fail(res,403,'Админы бүртгэлийг шууд устгах боломжгүй.');
      const removed=db.users[idx];
      db.users.splice(idx,1);
      db.results=db.results.filter(r=>r.userId!==removed.id);
      db.reviewQueue=(db.reviewQueue||[]).filter(r=>r.userId!==removed.id);
      db.questionReports=(db.questionReports||[]).filter(r=>r.userId!==removed.id);
      db.classes=(db.classes||[]).filter(c=>c.teacherId!==removed.id).map(c=>({...c,studentIds:c.studentIds.filter(id=>id!==removed.id)}));
      saveDB(db);
      for(const [token,session] of sessions)if(session.uid===removed.id)sessions.delete(token);persistSessions();
      for(const [attemptId,attempt] of attempts)if(attempt.userId===removed.id)attempts.delete(attemptId);
      return json(res,200,{ok:true,message:'Хэрэглэгчийн бүртгэл болон тестийн түүхийг устгалаа.'});
    }
    if(pathname==='/api/results/people'&&req.method==='GET') {
      const report=filterResults(db,me,urlParams);
      if(report.error)return fail(res,403,report.error);
      const users=Array.from(new Map(report.rows.map(r=>[r.userId,{id:r.userId,full:r.full,email:r.email,role:r.role}])).values());
      return json(res,200,{users});
    }
    if(['/api/results','/api/results/export.xlsx','/api/results/print'].includes(pathname)&&req.method==='GET') {
      // Хэрэглэгч харах эрхгүй хүний мэдээллийг URL параметрээр хүссэн ч сервер өгдөггүй.
      const report=filterResults(db,me,urlParams);
      if(report.error)return fail(res,403,report.error);
      if(pathname==='/api/results')return json(res,200,{results:report.rows.slice(0,500),summary:report.summary});
      if(pathname==='/api/results/export.xlsx') {
        const bytes=xlsxReport(report.rows,report.summary,Object.fromEntries(urlParams));
        res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition':`attachment; filename="niigemlab_results_${new Date().toISOString().slice(0,10)}.xlsx"`,
          'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
        return res.end(bytes);
      }
      const page=printReport(report.rows,report.summary);
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
        'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"});
      return res.end(page);
    }
    if(pathname==='/api/progress/people'&&req.method==='GET') {
      if(me.role!=='admin' && !teacherMayManage(me))return fail(res,403,'Сурагчдын ахиц харах эрхгүй байна.');
      const people=db.users.filter(u=>maySeeProgress(me,u) && (u.role==='student'||u.id===me.id));
      return json(res,200,{people:people.map(u=>({id:u.id,full:u.full,role:u.role}))});
    }
    if(pathname==='/api/progress'&&req.method==='GET') {
      const id=urlParams.get('userId')||me.id;
      const target=db.users.find(u=>u.id===id);
      if(!maySeeProgress(me,target))return fail(res,403,'Энэ хэрэглэгчийн ахиц үзэх эрхгүй байна.');
      return json(res,200,progressFor(db,me,target));
    }
    const downloadMatch=pathname.match(/^\/api\/knowledge\/files\/([a-f\d-]+)$/);
    if(downloadMatch && req.method==='GET') {
      if(!allowed(me,'knowledge'))return fail(res,403,'Файл татах зөвшөөрөлгүй байна.');
      const item=db.knowledge.find(k=>k.id===downloadMatch[1]&&k.kind==='file');
      if(!item||!item.storedName||!/^[a-f\d-]{36}\.(pdf|docx?|pptx?)$/.test(item.storedName))return fail(res,404,'Файл олдсонгүй.');
      const fullPath=path.join(UPLOADS_DIR,item.storedName);
      let fileSize;try{fileSize=fs.statSync(fullPath).size}catch{return fail(res,404,'Файл хадгалалтад олдсонгүй.');}
      const name=String(item.filename||'material.pdf').replace(/[\r\n\\/]/g,'_');
      res.writeHead(200,{'Content-Type':FILE_TYPES[path.extname(name).toLowerCase()]?.mime||'application/octet-stream',
        'Content-Length':String(fileSize), 'Content-Disposition':`attachment; filename="material${path.extname(name).toLowerCase()}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'X-Content-Type-Options':'nosniff','Cache-Control':'private, no-store','Content-Security-Policy':"default-src 'none'; sandbox",'X-Frame-Options':'DENY'});
      return fs.createReadStream(fullPath).pipe(res);
    }
    if(pathname==='/api/knowledge/files'&&req.method==='POST') {
      if(!isContentAdmin(me))return fail(res,403,'Зөвхөн админ сургалтын файл оруулна.');
      const title=safe(urlParams.get('title'),150),category=safe(urlParams.get('category'),80),topic=safe(urlParams.get('topic'),100),summary=safe(urlParams.get('summary'),250);
      const filename=safe(urlParams.get('filename'),180);
      const ext=path.extname(filename).toLowerCase();
      if(!validMeta({title,category,summary,topic})||!filename||filename.includes('/')||filename.includes('\\')||!FILE_TYPES[ext])return fail(res,400,'Гарчиг, бүлэг, файлын төрлөө шалгана уу. Зөвхөн PDF, DOC, DOCX, PPT, PPTX файл оруулна.');
      if(!['application/octet-stream',FILE_TYPES[ext].mime].includes((req.headers['content-type']||'').split(';')[0]))return fail(res,415,'Файлын агуулгын төрөл буруу байна.');
      const bytes=await readBinary(req);
      if(!matchesSignature(ext,bytes))return fail(res,400,'Файлын жинхэнэ формат сонгосон өргөтгөлтэй таарахгүй байна.');
      // Хүлээх зуур өөр хэрэглэгч DB-д өөрчлөлт хийсэн байж болно.
      const newestDB=loadDB();
      if(!isContentAdmin(userFor(req,newestDB)))return fail(res,403,'Админы эрх хүчинтэй биш байна.');
      const storedName=crypto.randomUUID()+ext;
      fs.writeFileSync(path.join(UPLOADS_DIR,storedName),bytes,{flag:'wx',mode:0o600});
      const item={id:crypto.randomUUID(),kind:'file',title,category,topic,summary,filename,storedName,mime:FILE_TYPES[ext].mime,size:bytes.length,createdAt:new Date().toISOString()};
      try{newestDB.knowledge.unshift(item);saveDB(newestDB)}catch(err){fs.rmSync(path.join(UPLOADS_DIR,storedName),{force:true});throw err}
      return json(res,201,{item:{...item,storedName:undefined}});
    }
    if(pathname==='/api/knowledge'&&req.method==='GET') {
      if(!allowed(me,'knowledge'))return fail(res,403,'Мэдлэгийн сан үзэх эрхийг админ олгоогүй байна.');
      return json(res,200,{items:db.knowledge.map(({storedName,...item})=>item)});
    }
    if(pathname==='/api/knowledge'&&req.method==='POST') {
      if(!isContentAdmin(me))return fail(res,403,'Зөвхөн админ нийтлэл нэмнэ.');
      const b=await bodyJSON(req),title=safe(b.title,150),category=safe(b.category,80),summary=safe(b.summary,250),topic=safe(b.topic,100),body=safe(b.body,8000);
      if(!validMeta({title,category,summary,topic})||body.length<10)return fail(res,400,'Нийтлэлийн гарчиг, бүлэг, агуулгыг бүрэн оруулна уу.');
      const item={id:crypto.randomUUID(),kind:'article',title,category,topic,summary,body,createdAt:new Date().toISOString()};db.knowledge.unshift(item);saveDB(db);return json(res,201,{item});
    }
    const articleMatch=pathname.match(/^\/api\/knowledge\/([a-f\d-]+)$/);
    if(articleMatch&&['PATCH','DELETE'].includes(req.method)) {
      if(req.method==='DELETE'&&me.role!=='admin')return fail(res,403,'Материал устгах эрх зөвхөн үндсэн админд байна.');
      if(!isContentAdmin(me))return fail(res,403,'Зөвхөн админ нийтлэл засна.');
      const index=db.knowledge.findIndex(x=>x.id===articleMatch[1]);if(index<0)return fail(res,404,'Нийтлэл олдсонгүй.');
      if(req.method==='DELETE'){const removed=db.knowledge.splice(index,1)[0];saveDB(db);if(removed.kind==='file'&&/^[a-f\d-]{36}\.(pdf|docx?|pptx?)$/.test(removed.storedName||''))fs.rmSync(path.join(UPLOADS_DIR,removed.storedName),{force:true});return json(res,200,{ok:true});}
      if(db.knowledge[index].kind==='file')return fail(res,400,'Файлыг засахын тулд устгаад шинээр оруулна уу.');
      const b=await bodyJSON(req),title=safe(b.title,150),category=safe(b.category,80),summary=safe(b.summary,250),topic=safe(b.topic,100),body=safe(b.body,8000);
      if(!validMeta({title,category,summary,topic})||body.length<10)return fail(res,400,'Нийтлэлийн мэдээлэл дутуу.');
      db.knowledge[index]={...db.knowledge[index],title,category,topic,summary,body};saveDB(db);return json(res,200,{item:db.knowledge[index]});
    }
    if(pathname==='/api/quiz/start'&&req.method==='POST'){
      if(!allowed(me,'test'))return fail(res,403,'Тест ажиллах эрхийг админ олгоогүй байна.');
      const b=await bodyJSON(req);
      if(b.quizId!==undefined&&typeof b.quizId!=='string')return fail(res,400,'Тестийн ID буруу байна.');
      const catalog=db.quizzes||[];
      const quiz=b.quizId?catalog.find(q=>q.id===b.quizId):(catalog.find(q=>q.id===DEFAULT_QUIZ_ID)||catalog.find(q=>q.published));
      if(!quiz)return fail(res,404,'Тест олдсонгүй.');
      if(!quiz.published&&!isContentAdmin(me))return fail(res,403,'Энэ тест одоогоор нийтлэгдээгүй байна.');
      const examMode=b.examMode===true&&quiz.kind==='eesh';
      if(b.examMode===true&&!examMode)return fail(res,400,'Жишиг шалгалтын горимд зөвхөн ЭЕШ төрлийн сорил сонгоно.');
      let assignmentId=null;
      if(b.assignmentId!==undefined){
        const classroom=db.classes?.find(c=>c.assignments.some(a=>a.id===b.assignmentId));
        const assignment=classroom?.assignments.find(a=>a.id===b.assignmentId);
        if(!assignment||assignment.quizId!==quiz.id||!classroom.studentIds.includes(me.id)||Date.parse(assignment.dueAt)<Date.now())return fail(res,403,'Энэ ангийн даалгавар танд хамаарахгүй эсвэл хугацаа дууссан.');
        assignmentId=assignment.id;
      }
      // Snapshot protects started attempts against test updates/deletions. Correct keys never go to clients.
      const snapshot=quizSnapshots(quiz.questions);
      const id=crypto.randomUUID(),deadline=Date.now()+quiz.durationMinutes*60*1000;
      saveAttempt(id,{userId:me.id,deadline,startedAt:Date.now(),quizId:quiz.id,quizTitle:quiz.title,quizKind:quiz.kind||'practice',examMode,originRefs:snapshot.map((_,i)=>({quizId:quiz.id,index:i})),assignmentId,questions:snapshot});
      return json(res,200,{attemptId:id,quizTitle:quiz.title,examMode,deadline,maxPoints:snapshot.reduce((a,q)=>a+q.points,0),questions:snapshot.map((q,i)=>{
        const base={id:i+1,type:q.type,category:q.category,question:q.question,points:q.points,bloomLevel:q.bloomLevel||'unclassified',...(q.imageId?{image:'/api/pro/image/'+q.imageId}:{})};
        if(q.type==='single')return {...base,options:q.options};
        if(q.type==='matching')return {...base,leftItems:q.pairs.map(p=>p.left),rightChoices:q.rightChoices};
        return base;
      })});
    }
    if(pathname==='/api/quiz/drafts'&&req.method==='GET'){
      if(!allowed(me,'test'))return fail(res,403,'Тестийн эрх байхгүй.');
      return json(res,200,{drafts:[...attempts.entries()].filter(([id,a])=>a.userId===me.id&&a.deadline>Date.now()&&a.draft).map(([id,a])=>({id,deadline:a.deadline,title:a.quizTitle,updatedAt:a.draft.updatedAt,revision:a.draft.revision})).sort((a,b)=>b.updatedAt-a.updatedAt)});
    }
    if(pathname==='/api/quiz/draft'&&req.method==='POST'){
      const b=await bodyJSON(req),latest=loadDB(),u=userFor(req,latest),a=attempts.get(b.attemptId);
      if(!allowed(u,'test'))return fail(res,403,'Тестийн эрх байхгүй.');
      if(!a||a.userId!==u.id)return fail(res,404,'Оролдлого олдсонгүй.');
      if(Date.now()>=a.deadline)return fail(res,408,'Хугацаа дууссан.');
      if(!throttle(req,'draft-'+u.id,90,60000))return fail(res,429,'Хэт олон хадгалалт.');
      const rev=a.draft?.revision||0;
      if(b.revision!==rev)return json(res,409,{error:'Өөр төхөөрөмж дээр хариулт шинэчлэгдсэн. Сорилоо дахин сэргээнэ үү.',revision:rev});
      const qs=a.questions;
      const valid=(q,v)=>v===null||(q.type==='single'?Number.isInteger(v)&&v>=0&&v<q.options.length:q.type==='fill'?typeof v==='string'&&v.length<=250:Array.isArray(v)&&v.length===q.pairs.length&&v.every(x=>x===null||Number.isInteger(x)&&x>=0&&x<q.pairs.length)&&new Set(v.filter(x=>x!==null)).size===v.filter(x=>x!==null).length);
      if(!Array.isArray(b.answers)||b.answers.length!==qs.length||b.answers.some((v,i)=>!valid(qs[i],v))||!Number.isInteger(b.index)||b.index<0||b.index>=qs.length||!Array.isArray(b.flags)||b.flags.length>qs.length||b.flags.some(i=>!Number.isInteger(i)||i<0||i>=qs.length))return fail(res,400,'Ноорог буруу.');
      const draft={id:b.attemptId,deadline:a.deadline,answers:b.answers,index:b.index,flags:[...new Set(b.flags)],revision:rev+1,updatedAt:Date.now()};
      const updated={...a,draft};latest.activeAttempts={...(latest.activeAttempts||{}),[b.attemptId]:updated};saveDB(latest);attempts.set(b.attemptId,updated);
      return json(res,200,{revision:draft.revision,updatedAt:draft.updatedAt});
    }
    if(pathname==='/api/quiz/resume'&&req.method==='POST'){
      if(!allowed(me,'test'))return fail(res,403,'Тестийн эрх байхгүй.');
      const b=await bodyJSON(req),a=attempts.get(b.attemptId);
      if(!a||a.userId!==me.id)return fail(res,404,'Оролдлого олдсонгүй.');
      if(Date.now()>a.deadline)return fail(res,408,'Тестийн хугацаа дууссан.');
      return json(res,200,{attemptId:b.attemptId,quizId:a.quizId,quizTitle:a.quizTitle,examMode:Boolean(a.examMode),deadline:a.deadline,draft:a.draft||null,questions:a.questions.map((q,i)=>{
        const base={id:i+1,type:q.type,category:q.category,question:q.question,points:q.points,bloomLevel:q.bloomLevel||'unclassified',...(q.imageId?{image:'/api/pro/image/'+q.imageId}:{})};
        if(q.type==='single')return {...base,options:q.options};
        if(q.type==='matching')return {...base,leftItems:q.pairs.map(p=>p.left),rightChoices:q.rightChoices};
        return base;
      })});
    }
    if(pathname==='/api/quiz/submit'&&req.method==='POST'){
      if(!allowed(me,'test'))return fail(res,403,'Тестийн эрхийг админ цуцалсан байна.');
      const b=await bodyJSON(req),attempt=attempts.get(b.attemptId);
      if(!allowed(userFor(req,loadDB()),'test'))return fail(res,403,'Тестийн эрхийг админ цуцалсан байна.');
      if(!attempt||attempt.userId!==me.id)return fail(res,400,'Тестийн оролдлого олдсонгүй.');
      if(Date.now()>attempt.deadline+15_000){attempts.delete(b.attemptId);return fail(res,408,'Тестийн хугацаа дууссан байна. Дахин эхлүүлнэ үү.');}
      if(b.draftRevision!==undefined&&b.draftRevision!==(attempt.draft?.revision||0))return fail(res,409,'Өөр төхөөрөмж дээр хариулт шинэчлэгдсэн. Дахин сэргээнэ үү.');
      const qs=attempt.questions;
      if(!Array.isArray(b.answers)||b.answers.length!==qs.length)return fail(res,400,'Хариултын тоо буруу байна.');
      const isValidAnswer=(q,a)=>{
        if(a===null)return true;
        if(q.type==='single')return Number.isInteger(a)&&a>=0&&a<q.options.length;
        if(q.type==='fill')return typeof a==='string'&&a.length<=250;
        return Array.isArray(a)&&a.length===q.pairs.length&&a.every(v=>v===null||(Number.isInteger(v)&&v>=0&&v<q.pairs.length))&&new Set(a.filter(v=>v!==null)).size===a.filter(v=>v!==null).length;
      };
      if(b.answers.some((a,i)=>!isValidAnswer(qs[i],a)))return fail(res,400,'Хариултын өгөгдөл буруу эсвэл харгалзуулах сонголт давхардсан байна.');
      // Normalize only for comparisons: no guessing, no fuzzy acceptance of wrong terms.
      const normalText=value=>String(value??'').normalize('NFC').trim().replace(/\s+/g,' ').toLocaleLowerCase('mn-MN');
      const evaluation=qs.map((q,i)=>{
        const a=b.answers[i];
        if(q.type==='single'){
          const success=a===q.correct;
          return {success,earned:success?q.points:0,yourAnswer:a===null?'Хариулаагүй':q.options[a],correctAnswer:q.options[q.correct],review:{yourAnswer:a,correctAnswer:q.correct,options:q.options}};
        }
        if(q.type==='fill'){
          const success=typeof a==='string'&&q.accepted.some(v=>normalText(v)===normalText(a));
          return {success,earned:success?q.points:0,yourAnswer:!a?'Хариулаагүй':a,correctAnswer:q.accepted.join(' / '),review:{yourAnswer:a,correctAnswer:q.accepted.join(' / ')}};
        }
        const rightCount=a===null?0:a.filter((answer,j)=>answer===q.correctIndices[j]).length;
        const success=rightCount===q.pairs.length;
        const earned=Math.round(q.points*rightCount/q.pairs.length*100)/100;
        const yours=a===null?'Хариулаагүй':q.pairs.map((p,j)=>`${p.left} → ${a[j]===null?'Хариулаагүй':q.rightChoices[a[j]]}`).join('; ');
        const expected=q.pairs.map(p=>`${p.left} → ${p.right}`).join('; ');
        return {success,earned,yourAnswer:yours,correctAnswer:expected,review:{yourAnswer:yours,correctAnswer:expected,rightCount,pairCount:q.pairs.length}};
      });
      const questionSeconds=Array.isArray(b.questionSeconds)&&b.questionSeconds.length===qs.length&&b.questionSeconds.every(x=>Number.isInteger(x)&&x>=0&&x<=10800)?b.questionSeconds:[];
      const itemResponses=qs.flatMap((q,i)=>{const ref=attempt.originRefs?.[i];if(!ref?.quizId||!Number.isInteger(ref.index))return [];
        return [{quizId:ref.quizId,index:ref.index,fingerprint:questionContentSignature(q),success:evaluation[i].success,choice:q.type==='single'?b.answers[i]:null,seconds:questionSeconds[i]??null}]
      });
      const correct=evaluation.filter(x=>x.success).length;
      const earnedPoints=Math.round(evaluation.reduce((n,e)=>n+e.earned,0)*100)/100;
      const maxPoints=qs.reduce((n,q)=>n+q.points,0);
      const mistakes=qs.flatMap((q,i)=>evaluation[i].success?[]:[{number:i+1,category:q.category,question:q.question,yourAnswer:evaluation[i].yourAnswer,correctAnswer:evaluation[i].correctAnswer,points:q.points,explanation:q.explanation}]);
      const byCategory={};qs.forEach((q,i)=>{const c=q.category;byCategory[c]??={correct:0,total:0,earnedPoints:0,maxPoints:0};byCategory[c].total++;byCategory[c].maxPoints+=q.points;byCategory[c].earnedPoints+=evaluation[i].earned;if(evaluation[i].success)byCategory[c].correct++});
      const byBloom={};qs.forEach((q,i)=>{const k=q.bloomLevel||'unclassified';byBloom[k]??={correct:0,total:0,earnedPoints:0,maxPoints:0};byBloom[k].total++;byBloom[k].maxPoints+=q.points;byBloom[k].earnedPoints+=evaluation[i].earned;if(evaluation[i].success)byBloom[k].correct++});
      const latest=loadDB();updateReviewQueue(latest,me.id,qs,evaluation,attempt.originRefs);markMetric(latest,'quizSubmitted');latest.results.push({id:crypto.randomUUID(),userId:me.id,quizId:attempt.quizId,quizTitle:attempt.quizTitle,correct,total:qs.length,earnedPoints,maxPoints,mistakes,byCategory,byBloom,assignmentId:attempt.assignmentId||null,quizKind:attempt.quizKind||'practice',examMode:Boolean(attempt.examMode),itemResponses,durationSeconds:Math.max(0,Math.round((Date.now()-(attempt.startedAt||Date.now()))/1000)),date:new Date().toISOString()});if(latest.activeAttempts)delete latest.activeAttempts[b.attemptId];saveDB(latest);attempts.delete(b.attemptId);
      return json(res,200,{quizTitle:attempt.quizTitle,quizKind:attempt.quizKind||'practice',examMode:Boolean(attempt.examMode),unanswered:b.answers.filter(a=>a===null||a===''||Array.isArray(a)&&a.every(v=>v===null)).length,durationSeconds:Math.max(0,Math.round((Date.now()-(attempt.startedAt||Date.now()))/1000)),byCategory,byBloom,quizId:attempt.quizId,correct,total:qs.length,earnedPoints,maxPoints,mistakes,review:qs.map((q,i)=>({type:q.type,category:q.category,question:q.question,...evaluation[i].review,explanation:q.explanation,points:q.points,earnedPoints:evaluation[i].earned,success:evaluation[i].success}))});
    }
    return fail(res,404,'Хүсэлт олдсонгүй.');
  }catch(err){recordOperationError(err?.status?`API ${err.status}: ${err.message}`:'Дотоод серверийн алдаа');console.error('API error:',err?.message||err);if(!res.headersSent)fail(res,err?.status||500,err?.status?err.message:'Серверийн алдаа гарлаа.');}
});
initialize().then(()=>server.listen(PORT,HOST,()=>{
  console.log(`НийгэмLab ажиллаж байна: http://${HOST}:${PORT}`);
  // Production: encrypted offsite backup every 24 hours, if all R2 variables are set.
  const offsiteTick=async()=>{
    try{
      if(!offsiteConfig())return;
      let last=null;try{last=JSON.parse(fs.readFileSync(path.join(DATA_DIR,'offsite-backup-status.json'),'utf8')).date}catch{}
      if(last&&Date.now()-Date.parse(last)<23*3600000)return;
      await backupOffsite(DATA_DIR);console.log('Encrypted offsite backup uploaded');
    }catch(err){console.error('Offsite backup failed:',err.message)}
  };
  const backupTimer=setInterval(offsiteTick,6*3600000);backupTimer.unref();
  const starter=setTimeout(offsiteTick,25000);starter.unref();
  const cleanup=setInterval(()=>{for(const [id,a] of attempts)if(a.deadline+3600000<Date.now())attempts.delete(id);for(const [id,a] of demos)if((a.expires||0)+3600000<Date.now())demos.delete(id)},3600000);cleanup.unref();
})).catch(err=>{console.error('Эхлүүлэхэд алдаа:',err.message);process.exitCode=1});
