# Install Friday

Friday ships as an Android app, a Windows/Linux desktop app and a web app/PWA. Pick one channel and stay with it, so updates come from the same place.

## Android

Friday is available from three Android channels:

### F-Droid repository

Add this repository in F-Droid:

```text
https://fridayapp.nl/fdroid/repo
```

In F-Droid: _Settings → Repositories → **+**_ and paste the URL. Then search for **Friday** and install it.

<p>
  <a href="https://fridayapp.nl/fdroid/repo">
    <img src="https://fridayapp.nl/fdroid/repo/index.png" alt="QR-code voor de Friday F-Droid-repository" width="140" />
  </a>
</p>

The same repository is also published on GitHub Pages at `https://jpdeerenberg.github.io/friday/fdroid/repo`.

### Obtainium

If you use [Obtainium](https://github.com/ImranR98/Obtainium), add the GitHub release page:

[Add Friday to Obtainium](https://apps.obtainium.imranr.dev/redirect.html?r=obtainium://add/https://github.com/JPDeerenberg/friday)

The redirect page opens Obtainium when it is installed and offers a download link otherwise. New GitHub releases become available in Obtainium without a separate store account.

### APK

Download the latest APK from [GitHub Releases](https://github.com/JPDeerenberg/friday/releases/latest). The asset is named `friday_<versionCode>.apk`. Android may ask you to allow installation from your browser or file manager.

**Verify the signature (optional).** Official release APKs are signed with certificate SHA-256 `a78c487208a97ffb2dadf9a69bdec2a6c0050b2f99ef528ed43a01dd5c5687a3` (DN `CN=Joris Deerenberg, O=Friday App`). Check with `apksigner verify --print-certs friday_<versionCode>.apk`; only install a build whose fingerprint matches.

**arm64 only.** Friday is built for 64-bit ARM phones (`arm64-v8a`). 32-bit ARM (`armeabi-v7a`) and x86 devices cannot install this APK. Most phones from the last several years are arm64; check the architecture if you are unsure.

Android features that are not in the web version:

- background sync with notifications for new grades, messages and homework deadlines;
- automatic Do Not Disturb during lessons (requires the Android DND permission);
- exact-alarm scheduling for sync and DND (Android 13+ asks for permission; without it Android may delay background work).

## Windows

Download the installer from [GitHub Releases](https://github.com/JPDeerenberg/friday/releases/latest) and run it. The app is not code-signed, so Windows SmartScreen can show a warning:

1. Choose **More info**.
2. Choose **Run anyway**.

Only install a build from the official `JPDeerenberg/friday` releases page.

## Linux

Download the installer for your distribution or the AppImage from [GitHub Releases](https://github.com/JPDeerenberg/friday/releases/latest).

For an AppImage, make it executable first:

```bash
chmod +x Friday*.AppImage
./Friday*.AppImage
```

The desktop app stores Magister tokens in the OS credential store (Secret Service on most desktops, Credential Manager on Windows). On minimal desktops without a running keyring service, login persistence may not work; install and unlock a compatible keyring first.

## Web and PWA

Open [fridayapp.nl](https://fridayapp.nl) in a modern browser. No installation is required.

To install it as an app:

- **Chrome/Edge (desktop or Android):** use the install icon in the address bar, or the browser menu → _Install Friday_ / _Add to Home screen_.
- **Safari on iPhone/iPad:** _Share → Add to Home Screen_. There is no native iOS app; the PWA is the supported iPhone route.

The web version needs an internet connection for live Magister data. Recent data can be served from the browser's offline cache, but writes (sending a message, handing in homework) still need the server.

Schools that log in through single sign-on cannot use the web password form. Use the desktop or Android app for those schools.

## Other channels (planned / not yet available)

These are documented so the status is honest and searchable; do not expect them to work today.

- **Winget (planned):** Friday is not in Winget yet. The GitHub installer is the supported Windows channel; it is unsigned, so SmartScreen shows a warning (see above).
- **macOS (planned):** there is no official macOS build or notarized `.dmg` yet. If an unsigned build is published later, macOS 15+ requires _System Settings → Privacy & Security → Open Anyway_; the old Control-click bypass no longer works. `xattr -dr com.apple.quarantine /Applications/Friday.app` is the terminal alternative. Only use a build that someone with a Mac has tested.
- **Flathub (planned):** the Flathub app ID will be `nl.fridayapp.Friday` (the Android ID stays `com.joris.friday`). Flathub builds from source and needs `--share=network`, `--socket=wayland`, `--socket=fallback-x11`, `--device=dri` and `--talk-name=org.freedesktop.secrets` so the OS keyring works in the sandbox. Not submitted yet.
- **iPhone/iPad:** no native app or IPA. Use the PWA via Safari → _Share → Add to Home Screen_. iOS web push only works for installed PWAs on iOS 16.4+, and there is no background sync or widgets.
- **32-bit Android:** no `armeabi-v7a` APK. Only arm64 phones are supported.

## Self-hosting

To run your own frontend and API, see [SELF-HOSTING.md](SELF-HOSTING.md). The API is stateless and needs no database for core mode.

## Updates

- **Android via F-Droid or Obtainium:** update through that app.
- **APK, Windows and Linux:** download the newer release from GitHub and install it over the existing version.
- **Web/PWA:** reload the page; the service worker picks up the new build.

Friday checks GitHub's release API about once a day for a newer version. There is no silent background updater: the app only tells you that a newer release exists and links to it.

## Data and uninstalling

See [PRIVACY.md](PRIVACY.md) for what is stored where. Logging out clears the session and cached app data; uninstalling the app removes its local data. Magister itself keeps your school data, independent of Friday.
