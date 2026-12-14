# НийгэмLab — апп суулгах заавар шинэчлэлт

- `Апп суулгах` гэсэн бүх товч Android, iPhone хоёрын **алхамчилсан зааврыг эхлээд** нээнэ.
- Хэрэглэгч Android / iPhone төрлөө гараар сонгож болно. Утасны төрлийг анхнаасаа автоматаар сонгоно.
- Android дээр Chrome суулгах хүсэлт өгсөн тохиолдолд **`Одоо суулгах`** товч зааврын доор харагдана.
- iPhone дээр Safari → Share → Add to Home Screen зааврыг харуулна. iOS дээр browser install popup-ийг хүчээр нээхгүй.
- Facebook, Instagram доторх хөтчөөс Chrome/Safari ашиглахыг тайлбарлана.
- PWA кэшийн хувилбарыг шинэчилсэн, сурагчдын өгөгдөл/бүртгэлийг өөрчлөөгүй.

## Railway-д шинэчлэх

1. Railway дахь `/data` Volume-ийн backup авна.
2. ZIP-ийг задлаад `NiigemLab` хавтсанд CMD нээнэ.
3. `npm test`
4. `railway link --project adorable-happiness --environment production --service sincere-forgiveness`
5. `railway up`
6. Railway Deployments → Active эсэхийг шалгана.
7. Android Chrome болон iPhone Safari дээр `Апп суулгах` товчийг дараад алхамчилсан заавар нээгдэж байгааг шалгана.
