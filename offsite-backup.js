'use strict';
// Optional, encrypted Cloudflare R2 backup using AWS Signature Version 4 (no npm dependency).
const fs=require('node:fs');
const path=require('node:path');
const zlib=require('node:zlib');
const crypto=require('node:crypto');
const H=x=>crypto.createHash('sha256').update(x).digest('hex');
const hmac=(k,s)=>crypto.createHmac('sha256',k).update(s).digest();
const config=()=>{
  const account=process.env.NIIGEMLAB_R2_ACCOUNT_ID||'';
  const bucket=process.env.NIIGEMLAB_R2_BUCKET||'';
  const id=process.env.NIIGEMLAB_R2_ACCESS_KEY_ID||'';
  const secret=process.env.NIIGEMLAB_R2_SECRET_ACCESS_KEY||'';
  const key=process.env.NIIGEMLAB_BACKUP_KEY||'';
  if(![account,bucket,id,secret,key].every(Boolean))return null;
  if(!/^[a-f0-9]{32}$/i.test(account)||!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)||!/^[a-f0-9]{64}$/i.test(key))throw Error('R2 account, bucket эсвэл 64 тэмдэгттэй backup key буруу.');
  return {account,bucket,id,secret,key:Buffer.from(key,'hex')};
};
function makeSnapshot(dataDir,maxBytes=100*1024*1024){
  const dbFile=path.join(dataDir,'db.json');
  const entries=[],uploadsDir=path.join(dataDir,'uploads');let total=0;
  if(fs.existsSync(uploadsDir)){
    const scan=(dir,relative='')=>{
      for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
        if(entry.isSymbolicLink())continue;
        const rel=relative?relative+'/'+entry.name:entry.name;
        const file=path.join(dir,entry.name);
        if(entry.isDirectory())scan(file,rel);
        else if(entry.isFile()){
          const stat=fs.statSync(file);total+=stat.size;
          if(total>maxBytes)throw Error('Нөөц файлын хэмжээ 100 MiB-ээс давлаа.');
          entries.push({name:rel,data:fs.readFileSync(file).toString('base64')});
        }
      }
    };scan(uploadsDir);
  }
  const db=fs.readFileSync(dbFile);total+=db.length;
  const arenaFile=path.join(dataDir,'arena.json'),arena=fs.existsSync(arenaFile)?fs.readFileSync(arenaFile):null;total+=arena?.length||0;
  if(total>maxBytes)throw Error('Нөөц файлын хэмжээ 100 MiB-ээс давлаа.');
  return zlib.gzipSync(Buffer.from(JSON.stringify({format:'niigemlab-backup-v1',createdAt:new Date().toISOString(),database:db.toString('base64'),...(arena?{arena:arena.toString('base64')}:{}),uploads:entries})),{level:6});
}
function encryptSnapshot(payload,key){
  const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
  const ciphertext=Buffer.concat([cipher.update(payload),cipher.final()]);
  return Buffer.concat([Buffer.from('NLBK1'),iv,cipher.getAuthTag(),ciphertext]);
}
function decryptSnapshot(payload,key){
  if(payload.subarray(0,5).toString()!=='NLBK1')throw Error('Unknown backup format');
  const d=crypto.createDecipheriv('aes-256-gcm',key,payload.subarray(5,17));
  d.setAuthTag(payload.subarray(17,33));
  return JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(payload.subarray(33)),d.final()])).toString('utf8'));
}
async function uploadR2(content,objectKey,c,fetcher=fetch){
  // AWS S3 SigV4 path-style PUT, Cloudflare R2 region auto.
  const host=c.account+'.r2.cloudflarestorage.com';
  const pathname='/'+c.bucket+'/'+objectKey.split('/').map(encodeURIComponent).join('/');
  const now=new Date(),amzDate=now.toISOString().replace(/[:-]|\.\d{3}/g,'');
  const date=amzDate.slice(0,8),payloadHash=H(content);
  const headers={'content-type':'application/octet-stream','host':host,'x-amz-content-sha256':payloadHash,'x-amz-date':amzDate};
  const canonicalHeaders=Object.entries(headers).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>k+':'+v+'\n').join('');
  const signedHeaders=Object.keys(headers).sort().join(';');
  const scope=date+'/auto/s3/aws4_request';
  const canonical=['PUT',pathname,'',canonicalHeaders,signedHeaders,payloadHash].join('\n');
  const stringToSign=['AWS4-HMAC-SHA256',amzDate,scope,H(canonical)].join('\n');
  const signingKey=hmac(hmac(hmac(hmac('AWS4'+c.secret,date),'auto'),'s3'),'aws4_request');
  const signature=crypto.createHmac('sha256',signingKey).update(stringToSign).digest('hex');
  const authorization=`AWS4-HMAC-SHA256 Credential=${c.id}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const response=await fetcher('https://'+host+pathname,{method:'PUT',headers:{...headers,Authorization:authorization},body:content,signal:AbortSignal.timeout(90000)});
  if(!response.ok)throw Error('R2 upload failed: HTTP '+response.status);
  return {objectKey,bytes:content.length,sha256:payloadHash};
}
async function backupOffsite(dataDir,fetcher=fetch){
  const c=config();if(!c)throw Error('R2 нөөцийн 5 хувьсагч бүрэн тохируулагдаагүй.');
  const filename='niigemlab-'+new Date().toISOString().replace(/[:.]/g,'-')+'.nlbk';
  const payload=encryptSnapshot(makeSnapshot(dataDir),c.key);
  const result=await uploadR2(payload,'daily/'+filename,c,fetcher);
  const statusFile=path.join(dataDir,'offsite-backup-status.json');
  fs.writeFileSync(statusFile,JSON.stringify({date:new Date().toISOString(),...result},null,2),{mode:0o600});
  return result;
}
module.exports={config,makeSnapshot,encryptSnapshot,decryptSnapshot,uploadR2,backupOffsite};
