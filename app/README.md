# Benzer Şarkı Bulucu (song-finder)

Bir şarkı linki (Spotify, YouTube, YouTube Music, Apple Music, Deezer) ya da `Sanatçı - Şarkı` metni alır; aynı sanatçının/türün
popülerlerini değil, karakteri (ruh hali, tempo, enstrümanlar, vokal, prodüksiyon, dönem hissi) gerçekten benzeyen ~15 şarkı döndürür.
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

Sırlar (`APP_PASSWORD`, `CLAUDE_CODE_OAUTH_TOKEN`, `LASTFM_API_KEY`) komut satırında `-e ANAHTAR=değer` ile **verilmez** (kabuk geçmişine ve süreç listesine düşer):
`.env.example`'dan kopyalanan, yalnız sahibinin okuyabildiği (`chmod 600`) ve depoya girmeyen bir dosyadan `--env-file` ile geçirilir.
`--init`, CLI'nin başlattığı alt süreçlerin (ffmpeg, analiz süreci) yetim kalmamasını ve sinyallerin doğru işlenmesini sağlar.
Uygulama kodu ve `public/` imajda root'a aittir, çalışma kullanıcısı (`node`) yalnız `/data`'ya yazabilir.

Konteynerde CLI kimliği `CLAUDE_CODE_OAUTH_TOKEN` ile gelir (`claude setup-token` üretir). Konteynerde `APP_PASSWORD` zorunludur:
parola yokken sunucu yalnız 127.0.0.1'i dinler ve dışarıdan erişilemez. CLI `~/.claude` ve `/tmp` altına yazar; salt okunur
kök dosya sistemiyle çalıştırılacaksa bu yollar ve `/data` yazılabilir olmalıdır.

## Ortam değişkenleri

| Değişken | Varsayılan | Açıklama |
|---|---|---|
| `PORT` | `8080` | |
| `APP_PASSWORD` | boş | Giriş parolası, **en az 16 karakter** (daha kısaysa sunucu başlamaz; örn. `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"`). Boşsa giriş kapalı ve sunucu **yalnız 127.0.0.1**'i dinler. Genel giriş freni doğru parolayı asla engellemez (sahibi kilitlememek için), yani dağıtık denemelere karşı asıl koruma istemci başına geri çekilme ve parola uzunluğudur. |
| `HOST` | `0.0.0.0` | Yalnız parola varken geçerli. |
| `BASE_PATH` | boş | Yayın öneki (`/song-finder`). Oturum çerezinin `Path` değeri; önek soyulmadan gelen istekler de kabul edilir. |
| `DATA_DIR` | `./data` | Sonuç JSON'ları, geçmiş dizini, oturum özetleri, `usage.jsonl` (kullanım günlüğü). Depoya girmez. |
| `SHARE_RESULTS` | `1` | `1`: sonuç sayfası linki bilen herkese açık (kimlik 128 bit rastgele). `0`: yalnız giriş yapan. Geçmiş listesi hiçbir zaman açık değildir. |
| `COOKIE_SECURE` | boş | `1`: çerez her zaman `Secure`. Normalde `X-Forwarded-Proto: https` görülünce eklenir. |
| `LASTFM_API_KEY` | boş | Last.fm `track.getSimilar` / `getTopTags`. Boşsa kaynak atlanır. |
| `CLAUDE_BIN` | `claude` | CLI ikilisi. |
| `SF_MODEL_RESEARCH`, `SF_MODEL_RANK` | `sonnet` | Araştırma işçileri ve sıralama için model. |
| `SF_MODEL_CHARACTER` | `SF_MODEL_RESEARCH` | Yalnız karakter işçisinin modeli. |
| `SF_TIMEOUT_RESEARCH_S`, `SF_TIMEOUT_RANK_S` | `300`, `180` | İşçi başına kesin süre sınırı (aşılırsa süreç öldürülür). |
| `SF_RESULT_COUNT` | `15` | Sonuç sayısı (5–25). |
| `AUDIO_SIM` | `1` | `0`: ses ölçümü kapalı. Model/paket/ffmpeg yoksa da arama ölçümsüz tamamlanır. |
| `AUDIO_MODEL_DIR` | `app/models` | `npm run fetch-model` ile doldurulan model dizini. Çalışma anında indirme yapılmaz. |
| `AUDIO_CONCURRENCY`, `AUDIO_THREADS` | `1`, `1` | Aynı anda işlenen önizleme sayısı (1–4) ve çıkarım iş parçacığı (1–8). |
| `AUDIO_MAX_TRACKS` | `180` | Bir aramada **hesaplanan** gömme sayısı için kesin üst sınır (önbellek isabetleri sayılmaz). |
| `AUDIO_TIME_BUDGET_S` | `420` | Ses ölçümünün süre sınırı; aşılırsa kalan parçalar ölçümsüz kalır. Doğrulanmış adaylar aşaması başlarken süre yeniden başlar (yavaş bir araştırma aşaması bütçeyi tüketmesin), ama oturum başından en çok 2 katı geçebilir. Ham havuz, kaynaklı adaylara ayrılan `AUDIO_MAX_TRACKS` payını kullanamaz. |
| `FFMPEG_BIN` | `ffmpeg` | |
| `CLAUDE_CODE_OAUTH_TOKEN` | boş | Konteynerde CLI kimliği. Uygulama okumaz, yalnız CLI'ye geçer. |

## Boru hattı

1. **Çözümleme** (`lib/input.js`, `lib/resolve.js`): girdi yalnız bilinen hostlardan kimlik çıkarılarak ayrıştırılır; kullanıcının URL'si
   hiçbir zaman çekilmez. Spotify embed sayfası / YouTube oEmbed / iTunes lookup / Deezer track ile ad alınır, Deezer (yedek iTunes) aramasıyla
   kanonik hale getirilir. Bulunamazsa "Sanatçı - Şarkı yazın" hatası döner.
2. **Aday toplama** (paralel; biri bozulursa diğerleri sürer):
   - `lastfm` (anahtar varsa) ve `listenbrainz` (MusicBrainz kimliği üzerinden): dinleyici davranışı verisi. ListenBrainz'in tamamı (MusicBrainz aramaları, yeniden denemeler dahil) ~20 sn'lik tek bir süre sınırına bağlıdır; aşılırsa kaynak notla atlanır, aramayı geciktirmez.
   - `community`: yalnız WebSearch/WebFetch yetkili Claude işçisi; forumlarda, listelerde gerçek kişilerin önerilerini kaynak URL'siyle toplar.
     Sayfayı okuyamadıysa aday `evidence: snippet` olur.
   - `character`: Claude işçisi önce karakter profilini çıkarır, sonra ~40 aday önerir. İstem şarkının müzikal DNA'sına
     (ritim/groove, tempo, armoni, aranjman yayı, vokal tınısı, prodüksiyon imzası) bağlanır; adayların en az yarısı şarkının kendi
     sahnesinin (aynı ülke + tür + dönem) **dışından** olmalıdır (`scope` alanı).
   - **ham havuz** (`lib/pool.js`, LLM yok): Deezer'da kaynak sanatçının "radio" listesi ve en yakın 3 ilişkili sanatçının radyoları
     (~80 parça). Havuz parçası tek başına hiçbir benzerlik iddiası taşımaz.
3. **Doğrulama ve temizlik** (`lib/candidates.js`): kaynakların önerdiği her aday Deezer'da (yedek iTunes) bulunmalıdır; uydurma şarkılar burada elenir.
   Remaster/canlı/feat. ekleri yok sayılarak tekilleştirilir; kaynak şarkının kendisi, cover/remix sürümleri ve aynı sanatçının şarkıları atılır.
4. **Ses benzerliği ölçümü** (`lib/audio.js`, `lib/audio-worker.js`): aşağıya bakın. Önce kaynakların önerdiği adaylar, sonra havuz ölçülür;
   en yakın ölçülen ve sahne dışındaki en çok 3 sanatçının radyosu ikinci tur olarak eklenir (liste böyle sahnenin dışına taşar).
5. **Sıralama**: araçsız bir Claude çağrısı. Girdi: profil + kaynak destekli adayların tümü (en çok 100) + havuzdan yalnız ölçümü
   **≥ 0,75** olan en iyi 30 parça; her adayın yanında ölçülen `audio` değeri. Adaylara yalnız numarayla atıf yapabildiği için yeni şarkı
   ekleyemez. Ölçümü 0,62'nin altında kalan aday, kaynak önermiş olsa bile düşürülür (yalnız topluluk kaynaklı, açıkça tematik bağlar hariç).
   Sanatçı başına en çok 2 şarkı sunucuda da zorlanır. Çağrı başarısız olursa önce ölçüm, sonra kaynak sayısına göre yedek sıralama kullanılır.
6. **Saklama**: sonuç `DATA_DIR/results/<id>.json` (`version: 2`; her sonuçta `audio` = ölçülen benzerlik ya da `null`; yalnız ölçümle
   bulunanların kaynağı `audio`). Aynı şarkı tekrar aranırsa önbellekten gelir; "Yeniden ara" yeni bir çalıştırma başlatır.

**Kullanım günlüğü** (`lib/usage.js`): boru hattını gerçekten çalıştıran her arama (önbellek isabeti değil), başarılı ya da başarısız,
`DATA_DIR/usage.jsonl` dosyasına tek satır JSON olarak eklenir (sıralı eklenir; yazma hatası aramayı bozmaz). Satır: `ts`, `label`
("Sanatçı – Şarkı"), `status` (`ok`/`failed`), `reason` (`catalog_unreachable`/`no_candidates`/`internal`; ham hata metni yazılmaz), `resultId`,
`elapsedMs`, `calls[]` (`worker`, `model`, `ok`, `input`, `output`, `cacheRead`, `cacheWrite`, `costUsd`, `durationMs`, `turns`) ve
`audio` (`measured`, `embedded`, `cached`, `msPerTrack`). Şarkı çözümlenemeden biten aramalar işçi çalıştırmadığı için kaydedilmez.
Dosya yoksa ilk açılışta saklanan sonuçlardan (`createdAt`, `stats`) oluşturulur (`backfilled: true`). Okurken yalnız dosyanın son ~4 MB'ı
ve en yeni 500 satır alınır; bozuk satır atlanır.

Aynı anda tek arama çalışır, en çok 3 arama sırada bekler; fazlası "meşgul" hatası alır. Soğuk önbellekle bir arama bu makinede 3–4 dakika sürer
(v1: ~1 dk); sürenin çoğu ~160 parçanın ölçümüdür.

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

- `GET api/session` → `{authRequired, authed, share}`
- `POST api/login` `{password}` → oturum çerezi (HttpOnly, SameSite=Strict). Hatalı denemelerde artan bekleme.
- `POST api/logout`
- `POST api/search` `{q, refresh?}` → `{jobId}` (giriş gerekir)
- `GET api/job/<id>/events` → SSE ilerleme (`stage`, `seed`, `source`, `activity`, `profile`, `verify`, sonunda `done {id}` ya da `fail {error}`); `GET api/job/<id>` aynı bilginin yoklama sürümü (giriş gerekir)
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
Konteynerde `BASE_PATH=/song-finder` verilmelidir.

Caddy parçasındaki `{?query}` yer tutucusu yeni bir Caddy sürümü ister (eski sürümlerde bu yer tutucu tanınmaz); hangi sürümden beri çalıştığı burada doğrulanmadı. Eski Caddy'de `redir` satırını sorgu dizisiz yazın (`/song-finder` → `/song-finder/`).

## Bilinen sınırlar

- **Reddit**: `reddit.com/*.json` 403. PullPush arşivi denendi: ilk istekte 429 ve "does not provide free scraping resources for agents"
  yanıtı verdi, sonuçlar da gürültülüydü; eklenmedi.
- Topluluk işçisi bu yüzden hâlâ zayıf (üç denemede 5, 0 ve 0 aday). Listeyi asıl taşıyan ölçüm + karakter işçisi + ham havuz.
- Ölçüm 30 sn'lik kesite bakar; kesit şarkının tipik olmayan bir bölümüyse yanıltabilir. Yalnız ölçümle bulunan parçaların açıklama
  metnini sıralayıcı kendi bilgisinden yazar, ölçümden değil.
- Deezer radyo listeleri her çağrıda değişir: aynı şarkı yeniden arandığında havuz ve sonuç biraz farklı çıkar.

## Denenmeyenler

- Docker imajı (root sahipli kod, `PORT`'a bağlı sağlık denetimi dahil) derlenmedi ve çalıştırılmadı (CLI kurulumu, `CLAUDE_CODE_OAUTH_TOKEN` ile kimlik, salt okunur dosya sistemi; yeni:
  ffmpeg kurulumu, `npm ci --ignore-scripts` ile onnxruntime-node'un Linux ikilisi, modelin imaja gömülmesi).
- Ses ölçümünün yayın sunucusundaki (2 paylaşımlı vCPU) hızı ölçülmedi; yavaşsa `AUDIO_MAX_TRACKS` düşürülmeli.
- Arayüzdeki ses benzerliği göstergesi gerçek tarayıcıda görülmedi (betik sahte DOM ile çalıştırılıp denendi).
- Last.fm kaynağı API anahtarı olmadan denenemedi.
- Caddy arkasında gerçek önekli yayın denenmedi (yerelde `BASE_PATH` ile önekli istekler ve çerez yolu denendi).
