# Benzer Şarkı Bulucu (song-finder)

Bir şarkı linki (Spotify, YouTube, YouTube Music, Apple Music, Deezer) ya da `Sanatçı - Şarkı` metni alır; aynı sanatçının/türün
popülerlerini değil, karakteri (ruh hali, tempo, enstrümanlar, vokal, prodüksiyon, dönem hissi) gerçekten benzeyen **az bilinen** şarkıları
bulur: ana liste "Keşifler" (hedef 25), ayrıca sesi çok yakın ölçülen ama zaten bilinen şarkılar için kısa bir "Bilinen benzerler" bölümü.
Her şarkı bilinirlik etiketi taşır (bkz. "Bilinirlik"); sonuç sayfasındaki **Bilinirlik** kaydırıcısı yeni arama yapmadan listeyi daraltır/genişletir.
Benzerlik yalnız tahmin edilmez, **ölçülür**: kaynak şarkının ve her adayın 30 sn'lik önizlemesi bir ses modeliyle (CLAP) karşılaştırılır.
Node 22+, tek npm bağımlılığı (`@huggingface/transformers`, yalnız ses ölçümü için) ve `ffmpeg`. Dil modeli olarak yerelde kurulu **Claude Code CLI** başsız kipte çalıştırılır (abonelik; API anahtarı/SDK yok).

## Çalıştırma

```sh
cd app && npm ci --ignore-scripts && npm run fetch-model && cd ..   # bir kez: bağımlılık + ses modeli (78 MB, app/models/)
node app/server.js                      # http://127.0.0.1:8080/  (parola yoksa yalnız bu makineden erişilir)
node --env-file=.env app/server.js      # .env.example'dan kopyalanan ayarlarla
cd app && node --test                   # birim testleri
```

Docker (denenmedi, bkz. "Denenmeyenler"):

```sh
docker build -t song-finder app
docker run --rm --init -p 127.0.0.1:8092:8080 -v song-finder-data:/data \
  --memory 1500m --cpus 1 --pids-limit 256 \
  --env-file song-finder.env -e BASE_PATH=/song-finder song-finder
```

`--memory`, `--cpus` ve `--pids-limit` değerleri **denenmemiş başlangıç değerleridir**: sunucu (2 vCPU / 4 GB VPS) canlı bir sesli sohbet sunucusuyla
paylaşıldığı için bir aramanın (CLI + ffmpeg + ONNX analiz süreci) bu makineyi tüketmesini önlemek içindir. Gerçek kullanımda `docker stats` ile
bakıp ayarlayın (bellek yetmezse analiz süreci OOM ile ölür ve arama ölçümsüz tamamlanır).

Sırlar (`APP_PASSWORD`, `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN`, `LASTFM_API_KEY`) komut satırında `-e ANAHTAR=değer` ile **verilmez** (kabuk geçmişine ve süreç listesine düşer):
`.env.example`'dan kopyalanan, yalnız sahibinin okuyabildiği (`chmod 600`) ve depoya girmeyen bir dosyadan `--env-file` ile geçirilir.
`--init`, CLI'nin başlattığı alt süreçlerin (ffmpeg, analiz süreci) yetim kalmamasını ve sinyallerin doğru işlenmesini sağlar.
Uygulama kodu ve `public/` imajda root'a aittir, çalışma kullanıcısı (`node`) yalnız `/data`'ya yazabilir.

Konteynerde CLI kimliği `ANTHROPIC_API_KEY` (Console kredisi) ya da `CLAUDE_CODE_OAUTH_TOKEN` (abonelik, `claude setup-token` üretir)
ile gelir; ikisi de varsa yalnız API anahtarı CLI'ye geçer. Konteynerde ya `PUBLIC=1` (herkese açık, günlük sınırlı) ya da
`APP_PASSWORD` gerekir: ikisi de yokken sunucu yalnız 127.0.0.1'i dinler ve dışarıdan erişilemez. CLI `~/.claude` ve `/tmp` altına yazar; salt okunur
kök dosya sistemiyle çalıştırılacaksa bu yollar ve `/data` yazılabilir olmalıdır.

## Ortam değişkenleri

| Değişken | Varsayılan | Açıklama |
|---|---|---|
| `PORT` | `8080` | |
| `APP_PASSWORD` | boş | Giriş parolası, **en az 16 karakter** (daha kısaysa sunucu başlamaz; örn. `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"`). Boşsa giriş kapalı ve sunucu **yalnız 127.0.0.1**'i dinler. Genel giriş freni doğru parolayı asla engellemez (sahibi kilitlememek için), yani dağıtık denemelere karşı asıl koruma istemci başına geri çekilme ve parola uzunluğudur. |
| `PUBLIC` | boş | `1`: herkese açık kip. Giriş yok (`APP_PASSWORD` yok sayılır), herkes arar; ücretli aramalar günlük sınırlarla sayılır (aşağıda "Günlük sınır"). `SHARE_RESULTS` kendiliğinden açıktır; `api/history`, `api/usage` ve `usage.html` sunulmaz; `refresh` yok sayılır ("Yeniden ara" görünmez). |
| `SF_DAILY_LIMIT` | `10` | Herkese açık kipte bir takvim gününde (Europe/Istanbul) bütün ziyaretçilerin toplam ücretli araması. `0`: ücretli arama kapalı, yalnız önbellekteki şarkılar açılır. |
| `SF_IP_DAILY_LIMIT` | `3` | Aynı gün içinde istemci adresi başına ücretli arama (IPv6'da /64 öneki). |
| `HOST` | `0.0.0.0` | Yalnız parola varken ya da `PUBLIC=1` iken geçerli. |
| `BASE_PATH` | boş | Yayın öneki (`/song-finder`). Oturum çerezinin `Path` değeri; önek soyulmadan gelen istekler de kabul edilir. |
| `DATA_DIR` | `./data` | Sonuç JSON'ları, geçmiş dizini, oturum özetleri, `usage.jsonl` (kullanım günlüğü). Depoya girmez. |
| `SHARE_RESULTS` | `1` | `1`: sonuç sayfası linki bilen herkese açık (kimlik 128 bit rastgele). `0`: yalnız giriş yapan. Geçmiş listesi hiçbir zaman açık değildir. |
| `COOKIE_SECURE` | boş | `1`: çerez her zaman `Secure`. Normalde `X-Forwarded-Proto: https` görülünce eklenir. |
| `LASTFM_API_KEY` | boş | Last.fm `track.getSimilar` / `getTopTags`. Boşsa kaynak atlanır. |
| `CLAUDE_BIN` | `claude` | CLI ikilisi. |
| `SF_MODEL_RESEARCH`, `SF_MODEL_RANK` | `sonnet` | Araştırma işçileri ve sıralama için model. |
| `SF_MODEL_CHARACTER` | `SF_MODEL_RESEARCH` | Yalnız karakter işçisinin modeli. |
| `SF_TIMEOUT_RESEARCH_S`, `SF_TIMEOUT_RANK_S` | `300`, `180` | İşçi başına kesin süre sınırı (aşılırsa süreç öldürülür). |
| `SF_RESULT_COUNT` | `25` | "Keşifler" listesinin hedef boyu (5–40). Yeterince az bilinen ve benzer aday yoksa daha az çıkar. "Bilinen benzerler" (en çok 6) ve kaydırıcı yedekleri (en çok 8 + 6) bunun üstüne saklanır. |
| `SF_EFFORT` | boş | İsteğe bağlı; iki Claude çağrısına `--effort` olarak geçer (`low`, `medium`, `high`, `xhigh`, `max`; başka değer yok sayılır). Boşsa CLI varsayılanı. Denenmedi: düşük değerin karakter işçisini hızlandırıp aday kalitesini düşürüp düşürmediği ölçülmedi. |
| `AUDIO_SIM` | `1` | `0`: ses ölçümü kapalı. Model/paket/ffmpeg yoksa da arama ölçümsüz tamamlanır. |
| `AUDIO_MODEL_DIR` | `app/models` | `npm run fetch-model` ile doldurulan model dizini. Çalışma anında indirme yapılmaz. |
| `AUDIO_CONCURRENCY`, `AUDIO_THREADS` | `1`, `1` | Aynı anda işlenen önizleme sayısı (1–4) ve çıkarım iş parçacığı (1–8). |
| `AUDIO_MAX_TRACKS` | `70` | Bir aramada **hesaplanan** gömme sayısı, kaynak şarkı dahil (önbellek isabetleri sayılmaz). Aramanın süresini asıl bu belirler: yayın makinesinde parça başına ~2,8 sn. Bölüşüm (`pipeline.audioBudget`): 1 kaynak şarkı, %20 ham havuz (ama kaynaklı adaylara en az 24 kalır), %40 dinleyici verisi, kalanı karakter işçisi; bir payın harcamadığı sonrakine kalır. |
| `AUDIO_TIME_BUDGET_S` | `240` | Ses ölçümünün süre sınırı; aşılırsa kalan parçalar ölçümsüz kalır. Karakter işçisi bitince süre yeniden başlar (yavaş bir araştırma aşaması bütçeyi tüketmesin), ama oturum başından en çok 2 katı geçebilir. |
| `FFMPEG_BIN` | `ffmpeg` | |
| `ANTHROPIC_API_KEY` | boş | CLI kimliği (Console kredisi). Uygulama okumaz, yalnız CLI'ye geçer; varsa abonelik belirteci geçmez. |
| `CLAUDE_CODE_OAUTH_TOKEN` | boş | CLI kimliği (abonelik). Uygulama okumaz, yalnız CLI'ye geçer. |

## Boru hattı

1. **Çözümleme** (`lib/input.js`, `lib/resolve.js`): girdi yalnız bilinen hostlardan kimlik çıkarılarak ayrıştırılır; kullanıcının URL'si
   hiçbir zaman çekilmez. Spotify embed sayfası / YouTube oEmbed / iTunes lookup / Deezer track ile ad alınır, Deezer (yedek iTunes) aramasıyla
   kanonik hale getirilir. Bulunamazsa "Sanatçı - Şarkı yazın" hatası döner.
2. **Aday toplama** (paralel; biri bozulursa diğerleri sürer):
   - `lastfm` (anahtar varsa, en çok 100 benzer parça) ve `listenbrainz` (MusicBrainz kimliği üzerinden, en çok 60): dinleyici davranışı verisi.
     ListenBrainz'in tamamı (MusicBrainz aramaları, yeniden denemeler dahil) ~20 sn'lik tek bir süre sınırına bağlıdır; aşılırsa kaynak notla atlanır, aramayı geciktirmez.
     Bu veriler saniyeler içinde gelir: karakter işçisi daha düşünürken doğrulanır, bilinirlikleri bulunur ve ölçülür (her kaynak kendi geçişinde).
   - `character`: Claude işçisi önce karakter profilini çıkarır, sonra **keşif** odaklı 40–45 aday önerir: küçük ve orta ölçekli sanatçılar,
     yerel sahneler, gözden kaçmış albüm parçaları; bilinen sanatçılardan en çok 8 ve yalnız single olmamış parçalar. İstem yine şarkının
     müzikal DNA'sına (ritim/groove, tempo, armoni, aranjman yayı, vokal tınısı, prodüksiyon imzası) bağlıdır; adayların en az yarısı
     şarkının kendi sahnesinin (aynı ülke + tür + dönem) **dışından** olmalıdır (`scope` alanı). Biter bitmez adayları doğrulanıp ölçüm
     kuyruğuna girer (dinleyici verisinin ölçümünü beklemeden).
   - **ham havuz** (`lib/pool.js`, LLM yok): Deezer'da kaynak sanatçının "radio" listesi (~80 parça; ilişkili sanatçıların radyoları
     çıkarıldı: az bilinen parçaları kaynaktan uzak ölçülüyordu). Yalnız az bilinen parçaları ölçülür; tek başına hiçbir benzerlik iddiası taşımaz.
   - Eski `community` (web topluluk önerileri) işçisi kaldırıldı: üç denemede 5, 0, 0 aday verdi. Onunla saklanmış
     eski sonuçlar ve kullanım günlüğü kayıtları aynen gösterilir.
3. **Doğrulama ve temizlik** (`lib/candidates.js`): kaynakların önerdiği her aday Deezer'da (yedek iTunes) bulunmalıdır; uydurma şarkılar burada elenir.
   Remaster/canlı/feat. ekleri yok sayılarak tekilleştirilir; kaynak şarkının kendisi, cover/remix sürümleri ve aynı sanatçının şarkıları atılır.
   Her adayın bilinirliği (`lib/popularity.js`) burada belirlenir.
4. **Bilinirlik ön elemesi ve ses ölçümü** (`candidates.selectForMeasure`, `lib/audio.js`): gömme bütçesi önce az bilinen adaylara gider
   (birden çok kaynağın önerdikleri, sonra karakter işçisininkiler); bilinen şarkılara yalnız "Bilinen benzerler" için birkaç yer, çok bilinenlere
   en çok bir yer (o da iki bağımsız kaynak önerdiyse) ayrılır. Önbellekteki gömmeler bedavadır ve hep ölçülür. Sanatçı başına en çok 2 hesaplama.
5. **Sıralama**: araçsız bir Claude çağrısı. Girdi: profil + yalnız **az bilinen** (keşif/az bilinen) adaylar: kaynak destekli olanlar
   (en çok 50; ölçümü eşiğin 0,05 altında kalanlar hiç gönderilmez) + havuzdan yalnız ölçümü **≥ 0,75** olan en iyi 20 parça; her adayın yanında
   ölçülen `audio` ve `fame`. Adaylara yalnız numarayla atıf yapabildiği için yeni şarkı ekleyemez; eşik altını düşürür.
   Çağrı başarısız olursa önce ölçüm, sonra kaynak sayısına göre yedek sıralama kullanılır.
6. **Listeyi kurma** (`candidates.assemble`): sıralayıcının ilk `SF_RESULT_COUNT` seçimi `main` ("Keşifler"), sonraki en çok 8'i `reserve`.
   Bilinen şarkılardan ölçümü havuz eşiğinin (≥ 0,75, düşük ölçülen çalıştırmada uyarlanır) üstünde olanlar `known` ("Bilinen benzerler",
   en çok 6); çok bilinen bir şarkı bu bölüme yalnız ≥ 0,85 ölçülürse ve en çok bir tane girer. Eşiğin altında kalıp çalıştırmanın tabanının
   üstünde olan bilinenler `reserve` (en çok 6). Tüm listede sanatçı başına en çok 2 şarkı. Liste baştan sona ölçülen benzerliğe göre sıralı saklanır.
7. **Saklama**: sonuç `DATA_DIR/results/<id>.json` (`version: 3`; her şarkıda `audio` = ölçülen benzerlik ya da `null`, `section`
   (`main`/`known`/`reserve`), `tier` ve ham sinyal `popularity: {rank, fans}`; yalnız ölçümle bulunanların kaynağı `audio`).
   `version: 2` sonuçlar (bölümsüz, bilinirliksiz) olduğu gibi tek liste olarak gösterilir. Aynı şarkı tekrar aranırsa önbellekten gelir;
   "Yeniden ara" yeni bir çalıştırma başlatır. `stats.timings` aşama sürelerini, `stats.audio.budget` gömme bölüşümünü tutar (yalnız oturum sahibi görür).

## Bilinirlik

`lib/popularity.js`, ücretsiz iki Deezer sayısıyla dört kademe verir: parçanın `rank` değeri (0 – ~1 000 000; güncel dinlenmeyi izler,
küçük pazarlarda sıkışıktır: Türkiye'nin her dönem hitleri 170–400 bin arasındadır) ve sanatçının takipçi sayısı `fans` (sanatçı başına bir istek,
bellekte önbellekli; Türkiye için sıkışık değildir, "büyük sanatçının şarkısı"nı ayırır).

| Kademe | Etiket | Kural (ilk tutan) |
|---|---|---|
| `mega` | çok bilinen | rank ≥ 800 bin, ya da fans ≥ 500 bin ve rank ≥ 600 bin |
| `known` | bilinen | rank ≥ 400 bin, ya da fans ≥ 150 bin ve rank ≥ 150 bin |
| `lesser` | az bilinen | rank ≥ 200 bin, ya da fans ≥ 150 bin (büyük sanatçının az dinlenen parçası hiçbir zaman "keşif" değildir) |
| `discovery` | keşif | geri kalan |

rank'ı olmayan (yalnız iTunes'ta bulunan) parça `lesser` sayılır; takipçi sorgusu başarısız olursa rank tek başına karar verir (başarısız
sorgu 5 dakika tekrarlanmaz; aynı sanatçı için eşzamanlı sorgular tek isteği paylaşır, takipçi sorguları toplamda en çok 2 eşzamanlı).
Doğrulanan adayların yarısından fazlası rank'sız çıkarsa ya da katalog sorgularının yarısından fazlası başarısız olursa (Deezer sorunu) sonuç
bir notla gösterilir ama tohum önbelleğine yazılmaz (`cache: false`): aynı şarkının sonraki araması yeniden çalışır.

**Kalibrasyon**: Deezer'da bulunan, elle sınıflandırılmış 64 parça (küresel hitlerden obskür parçalara, Türkçe ve yabancı, eski ve yeni).
Sonuç: elle "bilinen" ya da "çok bilinen" denen 32 parçanın biri dışında hiçbiri az bilinen/keşif çıkmadı (Athena – Senden Benden Bizden:
rank 211 bin, 62 bin takipçi → az bilinen); elle "obskür" denen 18 parçanın 12'si keşif, 4'ü az bilinen, 2'si bilinen (Tunng – Bullets
rank 586 bin; Seksendört – Faili Meçhul, 340 bin takipçi); Türkiye'nin her dönem hitleri (Sezen Aksu – Gülümse, Duman – Senden Daha Güzel, Teoman – Paramparça) rank sıkışık olduğu için
"çok bilinen" yerine "bilinen" çıkar, ikisi de ana listeye giremediği için sonucu değiştirmez. Hata yönü bilerek temkinlidir: elle "orta"
denen 14 parçanın 8'i "bilinen" çıkar (ör. Grizzly Bear – Yet Again 460 bin, Big Star – Thirteen 442 bin). İlk gerçek denemede (Portugal. The Man –
So Young) bilinen eşiği 480 binin üstündeydi ve 25'lik ana listenin 10'u rank'ı 417–480 bin olan uluslararası indie parçalarıydı; eşik
400 bine indirildi (bu eşikle o 10 parça "bilinen" olur). İkinci ve üçüncü denemede (Duman – Senden Daha Güzel, Massive Attack – Teardrop) ana
listeler 19 keşif + 6 az bilinen ve 2 keşif + 17 az bilinen çıktı.
Bilinen sınır: rank güncel dinlenmeyi izlediği için, bugün küçük kalmış sanatçıların eski hitleri (ör. Eels – Novocaine For The Soul 235 bin,
Sneaker Pimps – 6 Underground 360 bin) "az bilinen" görünebilir.

**Kaydırıcı** (`public/filter.js`, saf fonksiyonlar): dört konum, "yalnız keşif" → "az bilinenler (varsayılan)" → "bilinenler dahil" → "hepsi".
Varsayılan konum tam olarak iki bölümlü varsayılan görünümü (`main` + `known`) çizer. "Yalnız keşif" varsayılan görünümün keşif kademesindeki
şarkılarını gösterir (yedekleri açmaz); üstteki konumlar varsayılan görünüme kademesi konuma kadar olan yedekleri ekler. Her konum, bir üstündekinin
alt kümesidir; liste benzerlik sırasını korur. Yeni istek yapılmaz; görünen sayı başlıkta güncellenir.
Son konum `localStorage`'da (`sf.popPos`) tutulur; depolama kapalıysa sayfa varsayılanla çalışır. Bilinirlik verisi olmayan eski sonuçlarda kaydırıcı gizlidir.

**Kullanım günlüğü** (`lib/usage.js`): boru hattını gerçekten çalıştıran her arama (önbellek isabeti değil), başarılı ya da başarısız,
`DATA_DIR/usage.jsonl` dosyasına tek satır JSON olarak eklenir (sıralı eklenir; yazma hatası aramayı bozmaz). Satır: `ts`, `label`
("Sanatçı – Şarkı"), `status` (`ok`/`failed`), `reason` (`catalog_unreachable`/`no_candidates`/`internal`; ham hata metni yazılmaz), `resultId`,
`elapsedMs`, `calls[]` (`worker`, `model`, `ok`, `input`, `output`, `cacheRead`, `cacheWrite`, `costUsd`, `durationMs`, `turns`) ve
`audio` (`measured`, `embedded`, `cached`, `msPerTrack`). Şarkı çözümlenemeden biten aramalar işçi çalıştırmadığı için kaydedilmez.
Dosya yoksa ilk açılışta saklanan sonuçlardan (`createdAt`, `stats`) oluşturulur (`backfilled: true`). Okurken yalnız dosyanın son ~4 MB'ı
ve en yeni 500 satır alınır; bozuk satır atlanır.

**Günlük sınır** (`lib/quota.js`, yalnız `PUBLIC=1`): arama sıraya girerken bir hak alır; şarkı zaten önbellekteyse ya da tanınamadan
biterse hak geri verilir (ücret yalnız karakter ve sıralama işçilerinde). Aynı şarkı o anda zaten aranıyorsa ikinci istek o işe katılır, hak
almaz. Sınır doluyken arama yine sıraya girer ama yalnız önbellekten: daha önce aranmış şarkı açılır, başkası `fail {code: limit_day | limit_ip}`
ile biter ve arayüz kısa bir mesajla Discord bağlantısını gösterir. Sayaçlar `DATA_DIR/quota.json`'da durur (yeniden başlatmada sıfırlanmaz):
bugünün toplamı, bugünün adres sayaçları (adres yalnız güne özgü rastgele tuzla özetlenmiş hâliyle) ve son 120 günün özeti (`runs`, `cacheHits`,
`deniedDay`, `deniedIp`). Gün değişince sayaçlar ve tuz yenilenir.

**Kullanım raporu**: `node scripts/kullanim.js [gün, varsayılan 14]` günlük ücretli arama, başarısız, tahmini maliyet, önbellekten açılan ve
sınıra takılan sayılarını basar (`usage.jsonl` + `quota.json`, salt okunur). Sunucuda: `ssh ist-1 'docker exec song-finder node scripts/kullanim.js 30'`.

Aynı anda tek arama çalışır, en çok 3 arama sırada bekler; fazlası "meşgul" hatası alır. Geliştirme makinesinde (parça başına 1,2–1,6 sn)
üç gerçek arama 151–165 sn sürdü; en uzun tek adım karakter işçisidir (45–97 sn), ölçüm onunla paralel yürür. Yayın makinesinde (~2,8 sn/parça)
59–69 hesaplanan gömmeyle tahmin ~3,5–4 dakikadır (ölçülmedi).

## Ses benzerliği

- **Model**: `Xenova/larger_clap_music_and_speech` (LAION CLAP'in müzik+konuşma modeli, Apache-2.0), 8 bit nicemlenmiş ONNX ses kulesi (78 MB),
  `@huggingface/transformers` (onnxruntime-node) ile CPU'da. Önizleme ffmpeg ile 48 kHz mono PCM'e çevrilir, 3×10 sn pencerenin
  gömmeleri ortalanır (512 boyut), benzerlik = kosinüs.
- **Ne ölçer**: iki kaydın 30 sn'lik kesitlerinin akustik yakınlığını (tını, enstrüman, prodüksiyon dokusu, enerji, tempo hissi).
  Sözleri, anlamı ve "aynı beste mi" sorusunu **ölçmez**: aynı şarkının başka tarzdaki cover'ı düşük çıkar.
- **Ölçek** (3 şarkı, 114 parçalık denemeden): aynı kaydın başka miksi 0,96; canlı sürüm / taklit 0,83–0,86; aynı sanatçının parçaları
  0,62–0,94; ilgisiz müzik (death metal, solo piyano, trap, techno, caz) 0,0–0,5, tek aykırı değer a cappella 0,64–0,66;
  tempo/enerji zıtları 0,16–0,64. Bu yüzden eşikler: havuzdan gösterme ≥ 0,75, "benzemiyor" < 0,62 (`lib/candidates.js` `AUDIO`).
  Küçük model (`clap-htsat-unfused`) denendi, ayırt etmedi (ilgisiz parçalar 0,3–0,9).
- **Maliyet** (bu makine, 1 iş parçacığı): parça başına ~0,85 sn işlem + ~0,3 sn indirme; analiz süreci en çok ~380 MB RSS.
  Süreç her aramada ayrı bir alt süreç olarak düşük öncelikle açılır, arama bitince kapanır; sunucunun kendi belleği büyümez.
- **Sınırlar**: `AUDIO_MAX_TRACKS`, `AUDIO_TIME_BUDGET_S`, parça başına 60 sn; gömmeler `DATA_DIR/audio-cache/<model etiketi>/` altında
  katalog parça kimliğiyle kalıcı saklanır (parça başına 2 KB).
- **Önizleme indirme**: yalnız Deezer/iTunes API'lerinin döndürdüğü hostlar (`cdn?-preview(-x).dzcdn.net`, `audio-ssl.itunes.apple.com`),
  https, yönlendirme yok, 3 MB ve 15 sn sınırı. ffmpeg'e hiçbir zaman URL ya da dosya adı verilmez: bayt dizisi stdin'den gider, ayrıştırıcı
  (`mp3`/`mov`) sihirli baytlara göre zorlanır ve `-protocol_whitelist pipe` kullanılır.

## Uç noktalar

Tüm yollar göreli kullanılır (önek bağımsız). Durum değiştirenler yalnız `application/json` kabul eder ve aynı kökenden gelmelidir.

- `GET api/session` → `{authRequired, authed, open, share}` (`open`: herkese açık kip)
- `POST api/login` `{password}` → oturum çerezi (HttpOnly, SameSite=Strict). Hatalı denemelerde artan bekleme. Herkese açık kipte `404`.
- `POST api/logout`
- `POST api/search` `{q, refresh?}` → `{jobId}` (giriş gerekir; herkese açık kipte herkes, günlük sınırla)
- `GET api/job/<id>/events` → SSE ilerleme (`stage`, `seed`, `source`, `activity`, `profile`, `verify`, sonunda `done {id}` ya da `fail {error, code?}`; `code` yalnız `limit_day` / `limit_ip`); `GET api/job/<id>` aynı bilginin yoklama sürümü (giriş gerekir; herkese açık kipte iş kimliğini bilen herkes)
- `GET api/history` → geçmiş aramalar (giriş gerekir)
- `GET api/usage` → `{items, totals}`: kullanım günlüğündeki en yeni 500 arama (yeniden eskiye) ve bugün (Europe/Istanbul takvim günü) / son 7 gün / listelenenlerin toplamı (arama sayısı, token türleri, varsayımsal maliyet, süre). **Her zaman** oturum sahibine özeldir, `SHARE_RESULTS=1` olsa da. Sayfa: `usage.html` (ana sayfadaki "Kullanım" bağlantısı yalnız girişliyken görünür). Maliyet CLI'nin bildirdiği varsayımsal API fiyatı karşılığıdır; gerçekte abonelik limitinden düşer.
- `GET api/result/<id>` → saklanan sonuç (`SHARE_RESULTS=1` ise linkle açık). Sayfa adresi: `?r=<id>`
- `GET api/preview?r=<sonuç kimliği>&i=<n>` → taze 30 sn önizleme URL'si (Deezer URL'leri imzalı ve süreli olduğu için çalma anında alınır). `i=0` kaynak şarkı, `i=n` (n ≥ 1) sonuçların n. sırasıdır; Deezer kimliği sunucuda saklanan sonuçtan bulunur, çağıran veremez (girişsiz paylaşım sayfası bu yolu kullanır). Yalnız oturum sahibi `?id=<deezerId>` da verebilir. Deezer sırası ~1,5 sn'den fazla birikmişse `503`; yanıtlar ~60 sn önbelleğe alınır, aynı anda gelen aynı istekler tek aramada birleşir.
- `GET healthz`

## Güvenlik notları

- Web'den gelen her şey ve model çıktısı güvenilmez kabul edilir: JSON olarak ayrıştırılır, tür/uzunluk/dizi boyutu doğrulanır
  (`lib/extract.js`), hiçbir zaman kabuğa, dosya yoluna ya da `innerHTML`'e gitmez. Arayüz DOM'u `textContent` ile kurar; yalnız http(s) linkler
  ve bilinen medya hostlarındaki kapak/ses adresleri kullanılır.
- CLI kabuksuz, argüman dizisiyle, boş bir geçici dizinde ve arındırılmış ortamla başlatılır (`lib/claude.js`): `--restricted`,
  `--strict-mcp-config`, araç olarak yalnız `WebSearch,WebFetch` (sıralayıcıda hiç araç yok). Değişken metin yalnız stdin'den verilir.
  `APP_PASSWORD`, `LASTFM_API_KEY`, `ANTHROPIC_API_KEY` ve üst Claude oturumuna ait değişkenler alt sürece geçmez.
- Sunucu yalnız sabit hostlara istek atar (Deezer, iTunes, Spotify embed, YouTube oEmbed, MusicBrainz, ListenBrainz, Last.fm
  ve yukarıdaki önizleme hostları).
- Claude CLI, istemdeki `@<yol>` anmalarını dosya içeriğine açar (araçlar kapalıyken bile). İstemlere katalog başlıkları ve web'den
  türeyen metin girdiği ve CLI ortamında OAuth belirteci bulunduğu için, `lib/claude.js` stdin'e ve `--system-prompt`'a giden
  metindeki her `@` karakterini tam genişlikli `＠` (U+FF20) ile değiştirir; hiçbir veri bir anma oluşturamaz.
- Herkese açık kipte para harcatan tek yol `api/search`'tür; sınır sunucuda, sıraya girerken ve `await` olmadan tek adımda denetlenir
  (paralel istekler dolmak üzere olan sınırı birlikte aşamaz). Adres anahtarı oran sınırlayıcınınkiyle aynıdır (`X-Forwarded-For` kuralı aşağıda).
  Çok adresli biri genel günlük sınırı doldurabilir; zarar o günün aramalarıyla sınırlıdır.
- Giriş denemeleri: istemci başına artan bekleme; genel fren yalnız **yanlış** parolaları reddeder (temiz kaydı olan bir istemcinin doğru
  parolası frende de girer). Karar gövde okunduktan sonra, `await` olmadan tek adımda verilir (paralel istekler kilidi aşamaz).
- Girişsiz okuyucu (`SHARE_RESULTS=1`) `api/result` ile yalnız sayfanın çizdiğini alır: ham girdi, önbellek anahtarı, token/maliyet,
  doğrulanamayan adaylar ve kaynak hata notları yalnız oturum sahibine gider. Kaynak rozeti, modelin verdiği adı değil bağlantının host adını gösterir.
- Ses analiz süreci arındırılmış ortamla başlar (uygulama sırları ve Claude değişkenleri geçmez); model yalnız yerel dizinden okunur.
- Oturum belirteci rastgeledir; diskte yalnız parolayla anahtarlanmış özeti tutulur (parola değişince oturumlar düşer).
- CSP: yalnız kendi betik/stil dosyaları; görsel için Deezer/iTunes/Spotify CDN'leri, ses için Deezer ve iTunes önizleme hostları.
- İstemci IP'si olarak `X-Forwarded-For`'un **son** değeri (Caddy'nin eklediği) yalnız TCP eşi loopback ya da özel ağ adresiyse (ters vekil / Docker köprüsü) kullanılır; başka her bağlantıda soket adresi esastır. Yine de uygulamayı doğrudan internete açmayın.

## Yayın

Hedef: `https://tools.ziroo.net/song-finder` (Caddy `handle_path` ile önek soyulur, bkz. `deploy/song-finder.caddy`; SSE için `flush_interval -1`).
Konteynerde `BASE_PATH=/song-finder` verilmelidir. `deploy/deploy.sh` konteyneri `PUBLIC=1` ile başlatır; parolalı kipe dönmek için
betikteki `PUBLIC=0` yapılıp yeniden çalıştırılır (`/etc/song-finder.env`'de `APP_PASSWORD` gerekir).

Caddy parçasındaki `{?query}` yer tutucusu yeni bir Caddy sürümü ister (eski sürümlerde bu yer tutucu tanınmaz); hangi sürümden beri çalıştığı burada doğrulanmadı. Eski Caddy'de `redir` satırını sorgu dizisiz yazın (`/song-finder` → `/song-finder/`).

## Bilinen sınırlar

- **Reddit**: `reddit.com/*.json` 403. PullPush arşivi denendi: ilk istekte 429 ve "does not provide free scraping resources for agents"
  yanıtı verdi, sonuçlar da gürültülüydü; eklenmedi.
- Topluluk işçisi bu yüzden zayıftı (üç denemede 5, 0 ve 0 aday) ve kaldırıldı. Listeyi taşıyan: dinleyici verisi + ölçüm + karakter işçisi + ham havuz.
- Karakter işçisinin adaylarının bir kısmı katalogda bulunmaz (denemelerde %0, %24, %8) ve bulunanların ~%40–55'i bilinirlik elemesine takılır.
- Türünün "kanon"u yüksek rank'lı olan şarkılarda (ör. trip-hop) yeterince az bilinen ve benzer aday kalmayabilir: Massive Attack – Teardrop
  denemesinde ana liste 25 yerine 19 çıktı.
- Ölçüm 30 sn'lik kesite bakar; kesit şarkının tipik olmayan bir bölümüyse yanıltabilir. Yalnız ölçümle bulunan parçaların açıklama
  metnini sıralayıcı kendi bilgisinden yazar, ölçümden değil.
- Deezer radyo listeleri her çağrıda değişir: aynı şarkı yeniden arandığında havuz ve sonuç biraz farklı çıkar.

## Denenmeyenler

- Docker imajı (root sahipli kod, `PORT`'a bağlı sağlık denetimi dahil) derlenmedi ve çalıştırılmadı (CLI kurulumu, `CLAUDE_CODE_OAUTH_TOKEN` ile kimlik, salt okunur dosya sistemi; yeni:
  ffmpeg kurulumu, `npm ci --ignore-scripts` ile onnxruntime-node'un Linux ikilisi, modelin imaja gömülmesi).
- Ses ölçümünün yayın sunucusundaki (2 paylaşımlı vCPU) hızı ölçülmedi; yavaşsa `AUDIO_MAX_TRACKS` düşürülmeli.
- `SF_EFFORT` gerçek bir aramada denenmedi (yalnız argümanın CLI'ye geçişi birim testle denendi).
- Last.fm kaynağı API anahtarı olmadan denenemedi.
- Caddy arkasında gerçek önekli yayın denenmedi (yerelde `BASE_PATH` ile önekli istekler ve çerez yolu denendi).
