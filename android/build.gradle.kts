import java.net.URI

plugins {
    alias(libs.plugins.android.application)
}

/** A value build.sh passes; a build without it stops here. */
fun needed(name: String): String = providers.gradleProperty(name).orNull ?: error("Pass -P$name, or build with android/build.sh")

val site = URI(needed("origin"))

/** Takes the web app's own icons, under names Android takes. */
abstract class WebIcons : DefaultTask() {
    @get:InputFile
    abstract val icon: RegularFileProperty

    @get:InputFile
    abstract val badge: RegularFileProperty

    @get:OutputDirectory
    abstract val resources: DirectoryProperty

    /** Copies the app's icon and its notification badge into the resources of the Android app. */
    @TaskAction
    fun take() {
        val images = resources.get().dir("drawable-nodpi").asFile
        icon.get().asFile.copyTo(images.resolve("icon.png"), overwrite = true)
        badge.get().asFile.copyTo(images.resolve("badge.png"), overwrite = true)
    }
}

val webIcons = tasks.register<WebIcons>("webIcons") {
    group = "build"
    description = "Takes the web app's own icons."
    icon = file("../static/icon-maskable-512.png")
    badge = file("../static/badge-96.png")
}

android {
    namespace = "clientsearch.app"
    compileSdk = 37
    defaultConfig {
        applicationId = needed("packageName")
        minSdk = 26
        targetSdk = 37
        versionCode = needed("versionCode").toInt()
        versionName = needed("versionCode")
        manifestPlaceholders["origin"] = site.toString()
        manifestPlaceholders["scheme"] = site.scheme
        manifestPlaceholders["host"] = site.host
        // Read by Android before it asks the site itself which app it vouches for.
        resValue("string", "asset_statements", """[{ "relation": ["delegate_permission/common.handle_all_urls"], "target": { "namespace": "web", "site": "$site" } }]""".replace("\"", "\\\""))
    }
    buildFeatures { resValues = true }
    signingConfigs {
        create("release") {
            storeFile = file(needed("keystore"))
            storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: error("Set ANDROID_KEYSTORE_PASSWORD")
            keyAlias = "clientsearch"
            keyPassword = storePassword
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs["release"]
        }
    }
    lint { abortOnError = true }
}

androidComponents {
    onVariants { it.sources.res?.addGeneratedSourceDirectory(webIcons, WebIcons::resources) }
}

// Every library, those of the libraries too, is of the version in gradle.lockfile.
dependencyLocking {
    lockAllConfigurations()
    lockMode = LockMode.STRICT
}

dependencies {
    implementation(libs.androidbrowserhelper)
    constraints { implementation(libs.guava.android) }
}

// The tool that runs lint while the app is built, and is not in it.
configurations.matching { it.name == "androidLintTool" }.configureEach {
    listOf(libs.bcpkix, libs.bcprov, libs.bcutil, libs.commons.lang3, libs.guava.jre, libs.httpclient).forEach { newer ->
        dependencyConstraints.add(project.dependencies.constraints.create(newer.get().toString()))
    }
}
