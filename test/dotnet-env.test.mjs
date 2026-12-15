import assert from 'node:assert/strict'
import test from 'node:test'
import { dotnetEnv } from '../manager/dotnet-env.mjs'

test('SDK children keep the isolated home and cannot opt into Windows PATH changes', () => {
  const original = Object.freeze({ Path: 'unchanged', DotNet_Cli_Home: 'private',
    DotNet_Add_Global_Tools_To_Path: 'true', DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: '1',
    DotNet_Generate_AspNet_Certificate: 'true', DOTNET_GENERATE_ASPNET_CERTIFICATE: '1' })
  assert.deepEqual(dotnetEnv(original, 'fallback'), {
    Path: 'unchanged', DOTNET_CLI_HOME: 'private', DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false',
    DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false',
  })
  assert.deepEqual(dotnetEnv({}, 'fixture'), {
    DOTNET_CLI_HOME: 'fixture', DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false',
    DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false',
  })
})
