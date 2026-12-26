# Build Ilson from source

**English** | [한국어](build.ko.md)

[Ilson](../README.md) · [Install](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

Working from a release ZIP? Go straight to [installation](start.md). To build locally, use Windows x64 and Node.js 24 or later.

## Build and test

For a documentation-only change, run `node --test test/docs.test.mjs` from the source root. It checks both languages, relative links, code examples and the staged guide layout. It does not execute all example commands.

If you redirect `USERPROFILE` and `APPDATA` to a temporary Windows profile for a manual CLI check, create `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup` in that profile. `status --json` checks this folder even with startup at sign-in off. A missing folder can give `Windows Startup folder unavailable`.

For a full build, you also need npm and a Rust compiler (`rustc` on PATH) with a working Windows linker. The build uses the Windows SDK resource compiler (`rc.exe`) when available to give `logon.exe` the display name **Ilson Server**. From a fresh source checkout, run each step only after the previous one succeeds.

```powershell
npm ci
npm run build:launcher
npm run check
npm test
```

The browser tests of the manager use an installed Edge or Chrome, or the program in `ILSON_TEST_BROWSER`. Without one they are reported as skipped.

After changing `src/host-child.ts`, the host commands or a model transport, also run Madang's tests that start this checkout. Without a Madang checkout the command fails.

```powershell
node scripts/test-madang.mjs "<MADANG>"
```

The build creates `bin/launcher.exe` and `bin/logon.exe`. With both launchers and the locked dependencies in the npm cache, install offline into a **new** absolute directory under an existing parent. The installer verifies imports and stages the runtime and operator docs. A running service stays on its current installation.

## Stage an installation

```powershell
node install.mjs --to "<ILSON_APP>"
Set-Location -LiteralPath "<ILSON_APP>"
```

The default install includes the server and CLI. For the optional web manager, use Windows x64 Node.js 24.18.0 and the Windows SDK resource compiler. Follow [the manager build instructions](../manager/README.md#installation) **instead of** the install command above. Use a fresh target for each installation.

## Build the portable ZIP

Use Windows x64 Node.js 24.18.0 and the Windows SDK resource compiler from the source root. Only a fresh offline build goes into the ZIP. Existing installations and user profiles stay out. Replace `<ZIP>` with the path printed by the build.

```powershell
node manager/build-portable.mjs "<OUTPUT>"
node manager/tests/portable.mjs "<ZIP>"
```

[Portable usage](../manager/README.md#portable-zip)

## Build standalone setup

Create a clean `--manager` stage and run these commands from the source root. The first builds a new file matching the stage version. The second tests installation, repair, simulated version changes and removal under a temporary directory. Keep the output outside the stage.

```powershell
node manager/build-setup.mjs "<ILSON_APP>" "<OUTPUT>\Ilson-Setup.exe"
node manager/tests/setup.mjs "<OUTPUT>\Ilson-Setup.exe"
```

[Connect a client](start.md) · [Upgrade an existing server](operations.md#upgrade-or-pause)
