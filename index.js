import { start } from './lib/server.js'

export default {
  id: 'magpie-hindsight-config',
  // 宿主写的是 server(...).then(...)，必须返回 Promise
  server: async (input, options) => {
    await start(options)
    return {}
  }
}