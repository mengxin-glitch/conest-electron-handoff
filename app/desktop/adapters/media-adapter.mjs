import {prepareImage, validateStaticImage} from '../../core/media.mjs';
import {normalizeAdapterHealth} from './index.mjs';

/**
 * Standard IMediaAdapter backed by built-in sharp (static images + GIF storyboards).
 * External FFmpeg is never required.
 */
export function createMediaAdapter({sharpLoader = () => import('sharp')} = {}) {
  let sharpAvailable = true;
  let detail = '静态图与 GIF 动图分镜均由内置 sharp 原生支持，无需配置 FFmpeg。';

  function health() {
    return normalizeAdapterHealth('media', {
      available: sharpAvailable,
      status: sharpAvailable ? 'available' : 'degraded',
      detail,
      capabilities: {
        staticImages: sharpAvailable,
        gifStoryboard: sharpAvailable ? 'builtin-sharp' : 'unavailable',
        ffmpegRequired: false,
      },
    });
  }

  async function probe() {
    try {
      const mod = await sharpLoader();
      sharpAvailable = typeof (mod?.default ?? mod) === 'function';
      detail = sharpAvailable
        ? '静态图与 GIF 动图分镜均由内置 sharp 原生支持，无需配置 FFmpeg。'
        : '未检测到可用的内置 sharp 图像解码器。';
    } catch {
      sharpAvailable = false;
      detail = '未检测到可用的内置 sharp 图像解码器。';
    }
    return health();
  }

  return Object.freeze({
    id: 'media',
    get available() {
      return sharpAvailable;
    },
    health,
    probe,
    prepareImage,
    validateStaticImage,
    close: async () => {},
  });
}
