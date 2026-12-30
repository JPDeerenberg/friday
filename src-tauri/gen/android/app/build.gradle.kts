import groovy.json.JsonSlurper

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

fun getVersionInfo(): Pair<Int, String> {
    val packageJson = file("../../../../package.json")
    val json = JsonSlurper().parse(packageJson) as Map<*, *>
    val versionName = json["version"] as String
    val parts = versionName.split(".").map { it.toInt() }
    require(parts.size == 3) { "package.json version must be in major.minor.patch format, got: $versionName" }
    val versionCode = parts[0] * 10000 + parts[1] * 100 + parts[2]
    return versionCode to versionName
}

val (appVersionCode, appVersionName) = getVersionInfo()

android {
    compileSdk = 36
    namespace = "com.joris.friday"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "com.joris.friday"
        minSdk = 24
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionName
    }
    androidResources {
        // Friday is Dutch; keep English as the framework fallback. Without
        // this every Material/AppCompat/WorkManager translation ships.
        localeFilters += listOf("nl", "en")
    }
    // Native libraries stay uncompressed in the APK on purpose.
    // `jniLibs.useLegacyPackaging = true` halves the download, but Android
    // extracts the ~20 MB .so on install, so the installed size grows. The
    // owner chose installed size; see fixes/app-size/baseline.md Phase 1.
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    jvmToolchain(17)
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.work:work-runtime-ktx:2.9.0")
    implementation("androidx.work:work-multiprocess:2.9.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20231013")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = "tauri.build.gradle.kts")
