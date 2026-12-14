# НийгэмLab v14 — «Апп суулгах» шинэчлэлт

## Нэмсэн зүйлс
- Зочны эхний нүүр, дээд навигаци, нэвтэрсэн сурагчийн самбарт «Апп суулгах» товч харагдана.
- Android / iPhone сонгох боломжтой, Монгол хэл дээрх алхамчилсан цонх.
- Android Chrome PWA prompt зөвшөөрөгдсөн үед «Одоо суулгах» товч гарна. Үгүй бол Chrome цэсний зааврыг үзүүлнэ.
- iPhone Safari-д Share → Add to Home Screen → Add (Open as Web App сонголттой бол идэвхжүүлнэ).
- Аль хэдийн standalone апп дотор нээгдсэн бол давхар суулгах товчийг нууна.
- Хувийн өгөгдөл, API, нэвтрэлт, оноо зэрэг мэдээллийг офлайн кэшлэхгүй. Интернэт шаардлагатай.
- Сайтын backend, өгөгдлийн хадгалалт, эрх, сорилын логик өөрчлөгдөөгүй.

## Railway-д шинэчлэх (Windows CMD)
1. Railway production-ийн /data Volume нөөц хуулбар үүсгэнэ; одоогийн mount болон Variables-ийг хадгална.
2. ZIP-ийг **Extract All** хийнэ. Доторх `NiigemLab` хавтас руу орно. `package.json`, `server.js`, `public` харагдаж байх ёстой.
3. CMD-ээс `npm test` ажиллуулж ногоон PASS үзүүлэлт шалгана.
4. `railway login` (шаардлагатай бол).
5. `railway link --project adorable-happiness --environment production --service sincere-forgiveness`
6. `railway status` ашиглан production үйлчилгээ зөв эсэхийг харна.
7. `railway up` ажиллуулж Railway Deployments → Active/Success шалгана.
8. Нүүр хуудсан дээрх «Апп суулгах» товч, Android Chrome, iPhone Safari үйлдэл, хуучин бүртгэл, тест, дүнг шалгана.

Энэ бол PWA суулгалтын урсгал. Play Store/App Store-д автоматаар нийтлэхгүй. Railway-д энэ ZIP-ийг бид таны өмнөөс байршуулж чадахгүй.
