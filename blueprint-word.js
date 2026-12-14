'use strict';
const fs=require('node:fs');
const path=require('node:path');
const execFile=require('node:util').promisify(require('node:child_process').execFile);
const {zip,xml}=require('./reports');
const {levels}=require('./public/blueprint-plan');
const wordNS='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const office='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const draw='http://schemas.openxmlformats.org/drawingml/2006';
const relNS='http://schemas.openxmlformats.org/package/2006/relationships';
const esc=s=>xml(String(s??'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,''));
function para(text,{bold=false,size=23,color='172033',before=0,keep=false}={}){
  const lines=String(text??'').split(/\r?\n/).map(s=>'<w:t xml:space="preserve">'+esc(s)+'</w:t>').join('<w:br/>');
  return '<w:p><w:pPr>'+(keep?'<w:keepNext/>':'')+'<w:spacing w:before="'+before+'" w:after="70"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>'+(bold?'<w:b/>':'')+'<w:color w:val="'+color+'"/><w:sz w:val="'+size+'"/></w:rPr>'+lines+'</w:r></w:p>';
}
function table(rows){
  const cols=rows[0].length,width=Math.floor(9300/cols);
  const borders=['top','left','bottom','right','insideH','insideV'].map(side=>'<w:'+side+' w:val="single" w:sz="4" w:color="BCC3D1"/>').join('');
  return '<w:tbl><w:tblPr><w:tblW w:type="dxa" w:w="9300"/><w:tblBorders>'+borders+'</w:tblBorders></w:tblPr><w:tblGrid>'+('<w:gridCol w:w="'+width+'"/>').repeat(cols)+'</w:tblGrid>'+rows.map((row,i)=>'<w:tr><w:trPr><w:cantSplit/></w:trPr>'+row.map(cell=>'<w:tc><w:tcPr><w:tcW w:type="dxa" w:w="'+width+'"/></w:tcPr>'+para(cell,{bold:i===0,size:21})+'</w:tc>').join('')+'</w:tr>').join('')+'</w:tbl>';
}
const letter=i=>String.fromCharCode(65+i);
function liveContent(q){
  if(q.type==='single')return {follow:q.options.map((text,i)=>({text:letter(i)+'. '+text})),answer:letter(q.correct)+'. '+q.options[q.correct]};
  if(q.type==='fill')return {follow:[],answer:q.accepted.join(' / ')};
  const right=q.pairs.map(p=>p.right);
  // Both documents use the same permutation, even across separate downloads.
  right.push(right.shift());
  const rows=[['Ойлголт','Сонголт'],...q.pairs.map((p,i)=>[(i+1)+'. '+p.left,letter(i)+'. '+right[i]])];
  return {follow:[{rows}],answer:q.pairs.map((p,i)=>(i+1)+'–'+letter(right.indexOf(p.right))).join(', ')};
}
async function makeWord({title,items,kind,sources,seedDir,dataDir}){
  const parts=[],images=new Map(),entries=[];
  let drawingNo=0,mediaBytes=0;
  async function picture(block){
    const key=block.asset||block.imageId;
    if(!images.has(key)){
      let bytes;
      if(block.asset) bytes=fs.readFileSync(path.join(seedDir,block.asset));
      else {
        if(!/^[a-f0-9-]{36}\.(png|jpg|webp)$/.test(key))throw {status:409,message:'Асуултын зураг тодорхойгүй байна.'};
        try{
          const file=path.join(dataDir,'uploads','exam-images',key);
          const result=await execFile('convert',['-limit','memory','80MiB','-limit','map','128MiB',file+'[0]','-auto-orient','-thumbnail','1200x900>','-strip','png:-'],{encoding:'buffer',timeout:10000,maxBuffer:8*1024*1024});
          bytes=result.stdout;
        }catch{throw {status:422,message:'Асуултын зургийг Word-д оруулж чадсангүй. Зургийн файл болон ImageMagick суулгацыг шалгана уу.'}}
      }
      mediaBytes+=bytes.length;
      if(mediaBytes>24*1024*1024)throw {status:413,message:'Зургийн нийт хэмжээ хэтэрлээ. Зургийн хэмжээг багасгана уу.'};
      const id='img'+(images.size+1), target='media/'+id+'.png';
      images.set(key,{id,target,w:bytes.readUInt32BE(16),h:bytes.readUInt32BE(20)});
      entries.push(['word/'+target,bytes]);
    }
    const m=images.get(key),scale=Math.min(9525,5800000/m.w,3700000/m.h),cx=Math.round(m.w*scale),cy=Math.round(m.h*scale);
    return '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="'+cx+'" cy="'+cy+'"/><wp:docPr id="'+(++drawingNo)+'" name="Зураг '+drawingNo+'"/><a:graphic><a:graphicData uri="'+draw+'/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="Зураг"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="'+m.id+'"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="'+cx+'" cy="'+cy+'"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
  }
  async function blocks(list){
    for(const b of list){
      if(b.asset || b.imageId)parts.push(await picture(b));
      else if(b.rows)parts.push(table(b.rows));
      else parts.push(para(b.text));
    }
  }
  const isKey=kind==='key';
  parts.push(para(title,{bold:true,size:33,color:'333273'}),para((isKey?'Багшийн түлхүүр':'Сурагчийн материал')+' · '+items.length+' даалгавар · '+items.reduce((s,q)=>s+q.points,0)+' оноо'));
  if(!isKey)parts.push(para('Нэр ______________________     Анги ______     Огноо ______________'));
  let previousSources=[];
  for(const [i,q] of items.entries()){
    const content=q.id.startsWith('xi-')?q:liveContent(q);
    if(isKey){
      parts.push(para((i+1)+'. '+q.topic+' · '+levels[q.bloom]+' · '+q.points+' оноо',{bold:true,before:140,keep:true}));
      parts.push(para(content.answer));
      if(q.explanation)parts.push(para(q.explanation));
      if(q.sourceRef)parts.push(para(q.sourceRef,{size:19}));
    }else{
      for(const source of q.sources||[]){if(!previousSources.includes(source))await blocks(sources[source]);}
      previousSources=q.sources||[];
      parts.push(para((i+1)+'. '+q.question+'  /'+q.points+' оноо/',{bold:true,before:160,keep:Boolean(content.follow.length||q.imageId)}));
      if(q.imageId)await blocks([{imageId:q.imageId}]);
      await blocks(content.follow);
      if(q.type!=='single' && q.type!=='multi')parts.push(para(Array.from({length:Math.min(4,q.points)},()=>'________________________________________________________________').join('\n')));
    }
  }
  const doc='<w:document xmlns:w="'+wordNS+'" xmlns:r="'+office+'" xmlns:wp="'+draw+'/wordprocessingDrawing" xmlns:a="'+draw+'/main" xmlns:pic="'+draw+'/picture"><w:body>'+parts.join('')+'<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1000" w:bottom="1000" w:left="1100" w:right="1100"/></w:sectPr></w:body></w:document>';
  entries.push(['word/document.xml',doc],['_rels/.rels','<Relationships xmlns="'+relNS+'"><Relationship Id="doc" Type="'+office+'/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>']);
  if(images.size)entries.push(['word/_rels/document.xml.rels','<Relationships xmlns="'+relNS+'">'+[...images.values()].map(m=>'<Relationship Id="'+m.id+'" Type="'+office+'/image" Target="'+m.target+'"/>').join('')+'</Relationships>']);
  return zip(entries);
}
module.exports={makeWord,liveContent};
