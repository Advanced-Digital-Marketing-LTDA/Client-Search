# The app on phones

`/install` says how to put ClientSearch on a phone or computer. It is one web app everywhere: iPhones and iPads add it from Safari, computers from Chrome or Edge, and Android phones from Chrome or with the Android app file.

The Android app opens the web app full screen in the phone's own browser (a [Trusted Web Activity](https://developer.chrome.com/docs/android/trusted-web-activity)), so it always shows what the site shows. It needs a new version only when something under `android/`, its icons (`static/icon-maskable-512.png` and `static/badge-96.png`) or the server's `ORIGIN` changes. Links to the site, such as the one that signs in by email, open in the app, and notifications come from it.

Each server has its own app, because the app holds the server's address. Its package name is the host backwards with `clientsearch` at the end: `app.clientsearch.example` gives `example.clientsearch.app.clientsearch`. Android takes only letters, digits and underscores there, and a letter first in each part, so a dash becomes `_` and a part that starts with a digit gets `N` in front: `4.client-search.example` gives `example.client_search.N4.clientsearch`. A new `ORIGIN` therefore needs a new app.

## Set it up once

1. Make the key that signs the app. It asks for a password.

   ```sh
   keytool -genkeypair -keystore clientsearch.jks -alias clientsearch -keyalg RSA -keysize 4096 -validity 10950 -dname CN=ClientSearch
   ```

   Keep the file and its password in a safe place. Android takes a new version only from the same key.
2. Read its fingerprint, the line that starts with `SHA256:`.

   ```sh
   keytool -list -v -keystore clientsearch.jks -alias clientsearch
   ```

3. Set the fingerprint as `ANDROID_CERT_SHA256` on the web server and deploy.
4. In the GitHub repository, under Settings, Secrets and variables, Actions, add:

   | Name | Kind | Value |
   | --- | --- | --- |
   | `ANDROID_ORIGIN` | Variable | The same value as the server's `ORIGIN`. |
   | `ANDROID_KEYSTORE` | Secret | The keystore file in base64: `base64 -w0 clientsearch.jks`. |
   | `ANDROID_KEYSTORE_PASSWORD` | Secret | Its password. |

5. Run the **Android app** workflow from the Actions tab. It publishes `clientsearch.apk` as a release.
6. Set `ANDROID_APP_URL` on the web server to `https://github.com/<owner>/<repository>/releases/latest/download/clientsearch.apk` and deploy. `/install` now offers the file.

For a new version, run the workflow again.

The build takes only the library versions in `android/gradle.lockfile`. After changing a version in `android/gradle/libs.versions.toml`, run the `./gradlew` line of `android/build.sh` once with `--write-locks` and commit the lockfiles.

## Google's developer verification

Google asks developers to verify who they are and to register each app's package name and signing key. Since 30 September 2026 this applies to apps from the large app stores in Brazil, Indonesia, Singapore and Thailand; apps downloaded from a website are not affected yet, and Google plans to extend it worldwide in 2027 ([Google's FAQ](https://developer.android.com/developer-verification/guides/faq)). Register the app in the Android Developer Console before then, so phones keep installing it without extra steps.

## Build it by hand

`android/build.sh` builds `android/clientsearch.apk`. It needs Java 17 or later, `curl`, `jq`, the Android SDK with platform 37 and the variables under [Android app](ENVIRONMENT.md#android-app).

It asks the server which app it vouches for, and stops unless the keystore's certificate is that one.
