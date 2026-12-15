import { createApp } from './app'
import { loadConfig } from './config'
import { logger } from './logger'

const config = loadConfig()
const app = createApp(config)

app.listen(config.port, () => {
  logger.info('server.started', 'HTTP server started', {
    port: config.port,
    vod_delivery: config.vodDelivery,
    live_delivery: config.liveDelivery,
    delivery_fallback: config.deliveryFallback,
    vod_background_cache: config.vodBackgroundCache,
    playlist_count: config.playlists.length,
  })
  if (!config.adminToken) {
    logger.warn(
      'server.admin_disabled',
      'Admin refresh endpoints are disabled because ADMIN_TOKEN is not set'
    )
  }
})
