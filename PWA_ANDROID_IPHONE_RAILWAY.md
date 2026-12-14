# НийгэмLab v14 — Android болон iPhone PWA (Railway)

Энэ хавтас нь v14-ийн **бүрэн эх код**. Өмнөх PWA файлуудыг өөрөөр солих шаардлагагүй. Apple touch icon болон iOS-ийн суулгах зааврыг нэмэв.

## Railway-д байрлуулах

1. **Railway дахь `/data` Volume-ийн нөөц хуулбар ав.** Уг Volume-д сурагчдын бүртгэл, тест, дүн, uploads хадгалагдана. Энэ ZIP өгөгдлийн санг оруулаагүй.
2. Railway дээр яг одоо ашиглаж буй Volume болон `RAILWAY_VOLUME_MOUNT_PATH=/data` эсвэл `NIIGEMLAB_DATA_DIR=/data` тохиргоог шалга. Production нууц үг, Variables-ийг солих шаардлагагүй.
3. ZIP-ийг задлаад `NiigemLab` хавтас дотор PowerShell / CMD нээ.
4. Node.js 20+ суулгасан эсэхээ шалгаад `npm test` ажиллуул.
5. Хэрэв Railway CLI байхгүй бол `npm install -g @railway/cli` ажиллуул.
6. Доорх командыг ажиллуул:

```powershell
railway login
railway link --project adorable-happiness --environment production --service sincere-forgiveness
railway up
```

7. Railway Deployments → Success/Active болсон эсэх; `https://ТАНЫ-ДОМЭЙН/api/health` → `{"ok":true}` эсэхийг шалга. Хуучин хэрэглэгчдийн бүртгэл, анги, сорил, дүн хэвийн байгааг баталгаажуул.
8. HTTPS-ээр нээгээд Android Chrome дээр **Install app / Add to Home screen**, iPhone Safari дээр **Share → Add to Home Screen → Add** ашиглан суулга.

## Техникийн чухал зүйл

- `public/manifest.webmanifest`, `public/sw.js`, `public/icon-192.png`, `public/icon-512.png` нь v14-д анхнаасаа байсан.
- `public/apple-touch-icon.png` (180×180) шинээр нэмсэн. `index.html` дотор iOS мета ба зааврыг нэмсэн.
- `server.js` зөвшөөрөгдсөн статик файлын жагсаалтад Apple icon нэмсэн.
- `public/sw.js` кэш хувилбарыг шинэчлэв; зөвхөн нийтэд нээлттэй статик файлуудыг кэшлэнэ. API, нэвтрэлт, хувийн дүн кэшлэгдэхгүй.
- iPhone Safari-г ашиглах нь зөвлөмж; PWA суулгах болон дэлгэцийн харагдац нь iOS хувилбараас хамаарна.
- Натив Android APK / iOS IPA, Play Store / App Store-д нийтлэх багц энд байхгүй.
- Production deployment ба бодит Android/iPhone төхөөрөмжийн туршилт хийгдээгүй.
