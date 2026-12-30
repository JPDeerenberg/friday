#!/usr/bin/env bash
# Friday vult deze regel in bij het downloaden. Leeg = testmodus.
LOGIN_URL=''
set -u

if [ -z "$LOGIN_URL" ]; then
  # Willekeurige challenge zonder bekende verifier: de code is onbruikbaar.
  challenge=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')
  LOGIN_URL="https://accounts.magister.net/connect/authorize?client_id=M6LOAPP&redirect_uri=m6loapp%3A%2F%2Foauth2redirect%2F&scope=openid%20profile%20offline_access%20magister.mobile%20magister.ecs&response_type=code%20id_token&state=fridaytest&nonce=fridaytestnonce000&code_challenge=${challenge}&code_challenge_method=S256"
  echo "TESTMODUS: de code hieronder kan niet gebruikt worden om in te loggen."
fi

lsregister=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
if [ ! -x "$lsregister" ]; then
  echo "Dit hulpprogramma werkt alleen op macOS."
  exit 1
fi

dir=$(mktemp -d)
app="$dir/Friday SSO Helper.app"
result="$dir/result"

cleanup() {
  osascript -e "tell application \"$app\" to quit" >/dev/null 2>&1 || true
  "$lsregister" -u "$app" >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT

escaped_result=${result//\\/\\\\}
escaped_result=${escaped_result//\"/\\\"}
osacompile -o "$app" -e 'on open location theURL' \
  -e "  set targetFile to \"$escaped_result\"" \
  -e '  set tmpFile to targetFile & ".tmp"' \
  -e '  try' \
  -e '    set f to open for access (POSIX file tmpFile) with write permission' \
  -e '    set eof f to 0' \
  -e '    write theURL to f as «class utf8»' \
  -e '    close access f' \
  -e '    do shell script "/bin/mv -f " & quoted form of tmpFile & " " & quoted form of targetFile' \
  -e '  end try' \
  -e 'end open location' || {
  echo "Kon het hulpprogramma niet bouwen."
  exit 1
}

plist="$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Delete :CFBundleURLTypes" "$plist" >/dev/null 2>&1 || true
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes array" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0 dict" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLName string nl.friday.sso.helper" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string m6loapp" "$plist"
"$lsregister" -f "$app" >/dev/null 2>&1

echo "Je browser gaat open. Log in met je schoolaccount."
echo "Vraagt je computer of 'Friday SSO Helper' de link mag openen? Kies Openen."
open "$LOGIN_URL" >/dev/null 2>&1

for _ in $(seq 600); do
  [ -f "$result" ] && break
  sleep 0.5
done

if [ ! -f "$result" ]; then
  echo "Geen code ontvangen. Probeer het opnieuw of gebruik de consolemethode in Friday."
  exit 1
fi

link=$(cat "$result")
printf '\n================ JOUW FRIDAY-CODE ================\n%s\n==================================================\n' "$link"
if printf '%s' "$link" | pbcopy 2>/dev/null; then
  echo "Al gekopieerd: ga terug naar Friday en plak."
else
  echo "Kopieer de hele regel hierboven en plak hem in Friday."
fi
echo "Deel deze code met niemand."
