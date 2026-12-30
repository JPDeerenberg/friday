#!/usr/bin/env bash
# Friday vult deze regel in bij het downloaden. Leeg = testmodus.
LOGIN_URL=''
set -u

for tool in xdg-mime xdg-open; do
  command -v "$tool" >/dev/null || { echo "Installeer eerst xdg-utils."; exit 1; }
done

if [ -z "$LOGIN_URL" ]; then
  # Willekeurige challenge zonder bekende verifier: de code is onbruikbaar.
  challenge=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')
  LOGIN_URL="https://accounts.magister.net/connect/authorize?client_id=M6LOAPP&redirect_uri=m6loapp%3A%2F%2Foauth2redirect%2F&scope=openid%20profile%20offline_access%20magister.mobile%20magister.ecs&response_type=code%20id_token&state=fridaytest&nonce=fridaytestnonce000&code_challenge=${challenge}&code_challenge_method=S256"
  echo "TESTMODUS: de code hieronder kan niet gebruikt worden om in te loggen."
fi

dir=$(mktemp -d)
apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
list="${XDG_CONFIG_HOME:-$HOME/.config}/mimeapps.list"
name=friday-sso-helper.desktop
scheme=x-scheme-handler/m6loapp
mkdir -p "$apps" "$(dirname "$list")"
previous=$(xdg-mime query default "$scheme" 2>/dev/null)

cleanup() {
  rm -f "$apps/$name"
  if [ -n "$previous" ] && [ "$previous" != "$name" ]; then
    xdg-mime default "$previous" "$scheme"
  elif [ -f "$list" ]; then
    sed -i "\|^$scheme=$name;*\$|d" "$list"
  fi
  rm -rf "$dir"
}
trap cleanup EXIT

cat >"$dir/handler.sh" <<HANDLER
#!/bin/sh
printf '%s' "\$1" >"$dir/result.tmp" && mv "$dir/result.tmp" "$dir/result"
HANDLER
chmod +x "$dir/handler.sh"
cat >"$apps/$name" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Friday login
Exec=$dir/handler.sh %u
NoDisplay=true
MimeType=$scheme;
DESKTOP
xdg-mime default "$name" "$scheme"
command -v update-desktop-database >/dev/null && update-desktop-database "$apps" 2>/dev/null

echo "Je browser gaat open. Log in met je schoolaccount."
echo "Vraagt de browser of 'Friday login' geopend mag worden? Kies Openen."
xdg-open "$LOGIN_URL" >/dev/null 2>&1 &

for _ in $(seq 600); do
  [ -f "$dir/result" ] && break
  sleep 0.5
done

if [ ! -f "$dir/result" ]; then
  echo "Geen code ontvangen. Probeer het opnieuw of gebruik de consolemethode in Friday."
  exit 1
fi

link=$(cat "$dir/result")
printf '\n================ JOUW FRIDAY-CODE ================\n%s\n==================================================\n' "$link"
if command -v wl-copy >/dev/null && printf '%s' "$link" | wl-copy 2>/dev/null; then
  echo "Al gekopieerd: ga terug naar Friday en plak."
elif command -v xclip >/dev/null && printf '%s' "$link" | xclip -selection clipboard 2>/dev/null; then
  echo "Al gekopieerd: ga terug naar Friday en plak."
else
  echo "Kopieer de hele regel hierboven en plak hem in Friday."
fi
echo "Deel deze code met niemand."
