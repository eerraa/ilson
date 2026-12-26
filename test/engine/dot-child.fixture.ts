// The model peer child exactly as Madang starts it, except that a failure also says why on stderr.
import { hostChild } from '../../src/host-child.ts'

await hostChild('pi-peer', error => {
  process.stderr.write(String((error as Error)?.message ?? error).slice(0, 200) + '\n')
  process.exitCode = 1
})
