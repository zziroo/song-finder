#!/usr/bin/env bash
# song-finder'ı VPS'e yayınlar: kaynak → /opt/song-finder, imaj derleme, konteyner, Caddy parçası.
# Kullanım (Git Bash, proje kökünden):  bash app/deploy/deploy.sh
# Sırlar bu betikten geçmez; sunucuda dururlar:
#   /etc/claude-token.env   CLAUDE_CODE_OAUTH_TOKEN (Claude aboneliği; ortak dosya)
#   /etc/song-finder.env    LASTFM_API_KEY, isteğe bağlı ANTHROPIC_API_KEY (Console kredisi; varsa abonelik belirteci
#                           CLI'ye geçmez), parolalı kipte APP_PASSWORD ve diğer ayarlar
# Env dosyaları `docker run` anında okunur: değiştirince bu betiği yeniden çalıştırın.
set -euo pipefail
export COPYFILE_DISABLE=1

HOST="${DEPLOY_HOST:-${HOST:-ist-1}}"
PORT=8092
# 1: herkese açık, günlük sınırlı (SF_DAILY_LIMIT / SF_IP_DAILY_LIMIT, varsayılan 10 / 3; env dosyasında değiştirilebilir).
# 0: eski parolalı kip; /etc/song-finder.env'de APP_PASSWORD gerekir. Kapatmak için 0 yapıp betiği yeniden çalıştırın.
PUBLIC=1
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=20 "$HOST")

cd "$(dirname "$0")/.."   # app/

echo "== kaynak kopyalanıyor"
"${SSH[@]}" 'mkdir -p /opt/song-finder/src /opt/song-finder/data && chown 1000:1000 /opt/song-finder/data && chmod 700 /opt/song-finder/data'
tar -cf - Dockerfile .dockerignore package.json package-lock.json server.js lib public scripts deploy/song-finder.caddy \
  | "${SSH[@]}" 'rm -rf /opt/song-finder/src.new && mkdir /opt/song-finder/src.new && tar -xf - -C /opt/song-finder/src.new && rm -rf /opt/song-finder/src && mv /opt/song-finder/src.new /opt/song-finder/src'

echo "== imaj derleniyor (düşük öncelikle)"
"${SSH[@]}" 'cd /opt/song-finder/src && nice -n 15 docker build -q -t song-finder . '

echo "== env dosyaları denetleniyor"
"${SSH[@]}" '
set -eu
test -s /etc/song-finder.env  || { echo "/etc/song-finder.env yok: LASTFM_API_KEY / ANTHROPIC_API_KEY ile oluşturun (chmod 600)"; exit 1; }
touch /etc/claude-token.env
chmod 600 /etc/claude-token.env /etc/song-finder.env
if grep -q "^ANTHROPIC_API_KEY=." /etc/song-finder.env; then echo "kimlik: ANTHROPIC_API_KEY (Console kredisi)";
elif grep -q "^CLAUDE_CODE_OAUTH_TOKEN=." /etc/claude-token.env; then echo "kimlik: CLAUDE_CODE_OAUTH_TOKEN (abonelik)";
else echo "CLI kimliği yok: /etc/song-finder.env içine ANTHROPIC_API_KEY=... ya da /etc/claude-token.env içine CLAUDE_CODE_OAUTH_TOKEN=... yazın"; exit 1; fi
if [ "'"$PUBLIC"'" = 1 ]; then echo "kip: herkese açık (APP_PASSWORD varsa yok sayılır)";
else grep -q "^APP_PASSWORD=." /etc/song-finder.env || { echo "APP_PASSWORD eksik (parolalı kip)"; exit 1; }; fi
'

echo "== konteyner yeniden başlatılıyor"
"${SSH[@]}" "
set -eu
docker rm -f song-finder >/dev/null 2>&1 || true
docker run -d --name song-finder --restart unless-stopped --init \
  --read-only --tmpfs /tmp:rw,nosuid,size=256m --tmpfs /home/node:rw,nosuid,uid=1000,gid=1000,mode=0700,size=32m \
  --cap-drop ALL --security-opt no-new-privileges \
  --memory 1500m --cpus 1 --pids-limit 256 \
  -p 127.0.0.1:${PORT}:8080 -v /opt/song-finder/data:/data \
  --env-file /etc/claude-token.env --env-file /etc/song-finder.env \
  -e BASE_PATH=/song-finder -e PUBLIC=${PUBLIC} song-finder >/dev/null
for i in \$(seq 1 30); do
  s=\$(docker inspect song-finder --format '{{.State.Health.Status}}' 2>/dev/null || echo yok)
  [ \"\$s\" = healthy ] && break
  sleep 2
done
echo \"durum: \$s\"
docker logs --tail 5 song-finder 2>&1
[ \"\$s\" = healthy ]
"

echo "== Caddy yolu"
"${SSH[@]}" 'install -m 644 /opt/song-finder/src/deploy/song-finder.caddy /opt/ziroo-sites/tools/song-finder.caddy && /opt/ziroo-edge/reload.sh'

echo "== canlı denetim"
curl -fsS -o /dev/null -w "https://tools.ziroo.net/song-finder/ → %{http_code}\n" https://tools.ziroo.net/song-finder/
