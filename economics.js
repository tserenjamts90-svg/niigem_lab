'use strict';
// Numeric economic exercises: never expose answer/formula/explanation until graded.
const seed=[
 {id:'00000000-0000-4000-8000-00000000ec01',title:'ДНБ-ий дефлятор',topic:'ДНБ ба үнийн түвшин',grade:'11',difficulty:'basic',question:'Нэрлэсэн ДНБ 1,200 тэрбум ₮, бодит ДНБ 1,000 тэрбум ₮ бол ДНБ-ий дефляторыг ол. Хариуг хувиар бич.',answer:120,tolerance:0,unit:'%',formula:'ДНБ-ий дефлятор = Нэрлэсэн ДНБ / Бодит ДНБ × 100',explanation:'1,200 / 1,000 × 100 = 120%. Суурь оны үнийн түвшин 100 гэж үзнэ.',points:2,published:true},
 {id:'00000000-0000-4000-8000-00000000ec02',title:'Инфляцын түвшин',topic:'Инфляц',grade:'11',difficulty:'basic',question:'ХҮИ өмнөх жил 125, энэ жил 130 болсон бол жилийн инфляцыг хувиар ол.',answer:4,tolerance:0.01,unit:'%',formula:'Инфляц = (Энэ жилийн ХҮИ − Өмнөх жилийн ХҮИ) / Өмнөх жилийн ХҮИ × 100',explanation:'(130 − 125) / 125 × 100 = 4%.',points:2,published:true},
 {id:'00000000-0000-4000-8000-00000000ec03',title:'Ажилгүйдлийн түвшин',topic:'Хөдөлмөрийн зах зээл',grade:'11',difficulty:'intermediate',question:'Эдийн засгийн идэвхтэй хүн ам 1,000, ажил эрхэлж буй хүн 920 бол ажилгүйдлийн түвшинг хувиар ол.',answer:8,tolerance:0,unit:'%',formula:'Ажилгүйдлийн түвшин = Ажилгүй хүн / Ажиллах хүч × 100',explanation:'Ажилгүй 1,000 − 920 = 80. Түвшин = 80 / 1,000 × 100 = 8%.',points:2,published:true},
 {id:'00000000-0000-4000-8000-00000000ec04',title:'Кейнсийн үржүүлэгч',topic:'Макро эдийн засаг',grade:'12',difficulty:'intermediate',question:'Ахиу хэрэглэх хандлага (MPC) 0.8 бол энгийн Кейнсийн зардлын үржүүлэгч хэд вэ?',answer:5,tolerance:0,unit:'дахин',formula:'k = 1 / (1 − MPC)',explanation:'k = 1 / (1 − 0.8) = 5. Энэ нь энгийн хаалттай эдийн засгийн загварын нөхцөл.',points:3,published:true},
 {id:'00000000-0000-4000-8000-00000000ec05',title:'Зах зээлийн тэнцвэрт үнэ',topic:'Эрэлт ба нийлүүлэлт',grade:'10',difficulty:'advanced',question:'Эрэлт Qd = 100 − 2P, нийлүүлэлт Qs = 20 + 2P бол тэнцвэрт үнэ P хэд вэ?',answer:20,tolerance:0,unit:'₮',formula:'Qd = Qs ⇒ 100 − 2P = 20 + 2P',explanation:'80 = 4P учраас P = 20. Тэнцвэрт тоо хэмжээ Q = 60.',points:3,published:true}
];
const isNum=n=>typeof n==='number'&&Number.isFinite(n);
function all(db){return Array.isArray(db.economicsProblems)?db.economicsProblems:seed}
function catalog(db,admin){return all(db).filter(x=>admin||x.published!==false).map(p=>{
 const {answer,tolerance,formula,explanation,...publicData}=p;
 return admin?{...publicData,answer,tolerance,formula,explanation}:publicData;
})}
function validate(b){
 const text=(key,max)=>typeof b[key]==='string'?b[key].trim().slice(0,max):'';
 const title=text('title',120),topic=text('topic',80),question=text('question',2000),formula=text('formula',500),explanation=text('explanation',2000),unit=text('unit',24);
 if(b.answer===undefined||b.answer===null||String(b.answer).trim()===''||b.tolerance===undefined||String(b.tolerance).trim()==='')throw Error('Зөв хариу ба зөрүүг оруулна уу.');
 const answer=Number(b.answer),tolerance=Number(b.tolerance),points=Number(b.points);
 if(title.length<3||question.length<12||explanation.length<8||formula.length<3||!topic)throw Error('Нэр, бүлэг, бодлого, томьёо, тайлбарыг бүрэн бичнэ үү.');
 if(!isNum(answer)||Math.abs(answer)>1e12||!isNum(tolerance)||tolerance<0||tolerance>1e9||!Number.isInteger(points)||points<1||points>20)throw Error('Хариу, зөвшөөрөх зөрүү эсвэл оноо буруу байна.');
 const grade=String(b.grade||'all'),difficulty=String(b.difficulty||'basic');
 if(!['all','6','7','8','9','10','11','12'].includes(grade)||!['basic','intermediate','advanced'].includes(difficulty))throw Error('Анги, түвшний утга буруу байна.');
 return {title,topic,grade,difficulty,question,answer,tolerance,unit,formula,explanation,points,published:b.published===true};
}
function grade(problem,raw){
 if(typeof raw!=='string'&&typeof raw!=='number')throw Error('Тоон хариулт оруулна уу.');
 const str=String(raw).trim().replace(',','.');
 if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(str)||str.length>40)throw Error('Зөвхөн тоон хариулт бичнэ үү (жишээ: 12.5).');
 const answer=Number(str);if(!Number.isFinite(answer)||Math.abs(answer)>1e12)throw Error('Хариултын утга буруу байна.');
 return {answer,correct:Math.abs(answer-problem.answer)<=problem.tolerance+1e-10};
}
module.exports={all,catalog,validate,grade};
