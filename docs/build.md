# Build Ilson from source

**English** | [한국어](build.ko.md)

[Ilson](../README.md) · [First run](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

Working from a release ZIP? Go straight to [installation](start.md). To build locally, use Windows x64 and Node.js 24 or later.

## Build and test

You also need npm and a Rust compiler (`rustc` on PATH) with a working Windows linker. The build uses the Windows SDK resource compiler (`rc.exe`) when available to give `logon.exe` the display name **Ilson Server**. From a fresh source checkout, run each step only after the previous one succeeds.

```powershell
npm ci
npm run build:launcher
npm run check
node --test
```

The build creates `bin/launcher.exe` and `bin/logon.exe`. With both launchers and the locked dependencies in the npm cache, install offline into a **new** absolute directory under an existing parent. The installer verifies imports and stages the runtime and operator docs. A running service stays on its current installation.

## Stage an installation

```powershell
node install.mjs --to "<ILSON_APP>"
Set-Location -LiteralPath "<ILSON_APP>"
```

The default install includes the server and CLI. For the optional manager, install the .NET 8 SDK and follow [the manager build instructions](../manager/README.md#installation) **instead of** the install command above. Use a fresh target for each installation.

[Connect a client](start.md) · [Upgrade an existing server](operations.md#upgrade-or-pause)
