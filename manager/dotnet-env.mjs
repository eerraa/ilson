// Windows passes one case-insensitive spelling of each key to CreateProcess.
// Suppress both persistent first-run changes, even with a fresh CLI home.
export function dotnetEnv(base, fallbackHome) {
  const env = Object.fromEntries(Object.entries(base).filter(([key]) =>
    !/^DOTNET_(ADD_GLOBAL_TOOLS_TO_PATH|GENERATE_ASPNET_CERTIFICATE|CLI_HOME)$/i.test(key)))
  const home = Object.entries(base).find(([key]) => /^DOTNET_CLI_HOME$/i.test(key))?.[1]
  return { ...env, DOTNET_CLI_HOME: home || fallbackHome,
    DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false' }
}
