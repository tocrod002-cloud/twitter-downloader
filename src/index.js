
const X_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'm.twitter.com'
]);

const MEDIA_HOSTS = new Set([
  'video.twimg.com',
  'pbs.twimg.com'
]);

// 明確識別本下載器，避免 FxTwitter 將 Worker 請求視為未知客戶端。
const APP_USER_AGENT =
  'XMediaDownloader/1.0 (+https://github.com/tocrod002-cloud/twitter-downloader)';

const wait = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

function parsePostLink(raw) {
  const text = String(raw || '').trim();

  if (!text || text.length > 2048) {
    throw new Error('請貼上完整的 X 帖子連結');
  }

  let url;

  try {
    url = new URL(
      /^https?:\/\//i.test(text)
        ? text
        : `https://${text}`
    );
  } catch {
    throw new Error('連結格式不正確');
  }

  if (
    !['https:', 'http:'].includes(url.protocol) ||
    !X_HOSTS.has(url.hostname.toLowerCase())
  ) {
    throw new Error(
      '只支援 x.com 或 twitter.com 帖子連結'
    );
  }

  const match = url.pathname.match(
    /^\/([^/]+)\/(?:status|statuses)\/(\d+)(?:\/|$)/
  );

  if (!match) {
    throw new Error(
      '找不到帖子 ID，請複製完整帖子連結'
    );
  }

  return {
    handle: match[1],
    id: match[2],
    url: url.toString()
  };
}

function number(value) {
  const n = Number(value);

  return Number.isFinite(n) && n > 0
    ? n
    : 0;
}

function mediaUrl(raw, expectedHost = '') {
  try {
    const url = new URL(raw);

    return (
      url.protocol === 'https:' &&
      MEDIA_HOSTS.has(url.hostname) &&
      (!expectedHost || url.hostname === expectedHost)
    ) ? url : null;
  } catch {
    return null;
  }
}

function originalPhoto(raw) {
  const url = mediaUrl(raw, 'pbs.twimg.com');

  if (!url) return null;

  url.searchParams.set('name', 'orig');

  return url.toString();
}

function photoFormat(raw, proposed = '') {
  const allowed = [
    'jpg',
    'jpeg',
    'png',
    'webp'
  ];

  const supplied = String(
    proposed || ''
  ).toLowerCase();

  if (allowed.includes(supplied)) {
    return supplied === 'jpeg'
      ? 'jpg'
      : supplied;
  }

  try {
    const url = new URL(raw);

    const queryFormat = String(
      url.searchParams.get('format') || ''
    ).toLowerCase();

    if (allowed.includes(queryFormat)) {
      return queryFormat === 'jpeg'
        ? 'jpg'
        : queryFormat;
    }

    const pathFormat = url.pathname.match(
      /\.(jpg|jpeg|png|webp)$/i
    )?.[1]?.toLowerCase();

    return pathFormat === 'jpeg'
      ? 'jpg'
      : (pathFormat || 'jpg');

  } catch {
    return 'jpg';
  }
}

function inferDimensions(variant) {
  let width = number(variant?.width);
  let height = number(variant?.height);

  if (!width || !height) {
    try {
      const url = new URL(
        variant?.url || ''
      );

      const match = url.pathname.match(
        /\/(\d{2,5})x(\d{2,5})(?:\/|$)/i
      );

      if (match) {
        width = Number(match[1]);
        height = Number(match[2]);
      }

    } catch {
      // 未知解析度保持為 0，不虛構尺寸。
    }
  }

  return {
    width,
    height
  };
}

function isMp4Variant(variant) {
  const url = mediaUrl(
    variant?.url,
    'video.twimg.com'
  );

  if (
    !url ||
    !url.pathname.toLowerCase().endsWith('.mp4')
  ) {
    return false;
  }

  const container = String(
    variant.container || ''
  ).toLowerCase();

  return (
    container === 'mp4' ||
    container === 'video/mp4' ||
    container === ''
  );
}

function bestMP4(item) {
  const candidates = new Map();

  const formats = Array.isArray(item?.formats)
    ? item.formats
    : [];

  for (const format of formats) {
    if (!isMp4Variant(format)) continue;

    const dimensions = inferDimensions(format);

    candidates.set(format.url, {
      url: format.url,
      width: dimensions.width,
      height: dimensions.height,
      bitrate: number(format.bitrate),
      size: number(format.size)
    });
  }

  // 同時比較主影片網址，避免漏掉 API 單獨提供的較高清版本。
  if (isMp4Variant(item)) {
    const dimensions = inferDimensions(item);

    const previous = candidates.get(item.url);

    if (!previous) {
      candidates.set(item.url, {
        url: item.url,
        width: dimensions.width,
        height: dimensions.height,
        bitrate: number(item.bitrate),
        size: number(item.size || item.filesize)
      });
    } else {
      previous.width ||= dimensions.width;
      previous.height ||= dimensions.height;
      previous.bitrate ||= number(item.bitrate);
      previous.size ||= number(
        item.size || item.filesize
      );
    }
  }

  const options = [
    ...candidates.values()
  ];

  // 第一優先：解析度。
  // 第二優先：bitrate。
  // 第三優先：檔案大小。
  options.sort((a, b) =>
    (b.width * b.height) -
    (a.width * a.height) ||
    b.bitrate - a.bitrate ||
    b.size - a.size
  );

  if (!options.length) return null;

  const best = options[0];

  const hasUnknownDimensions = options.some(
    option =>
      !option.width ||
      !option.height
  );

  return {
    ...best,

    quality:
      hasUnknownDimensions
        ? 'partial'
        : 'listed',

    optionsCount: options.length
  };
}

function fromFx(status) {
  const media = status?.media || {};

  const all =
    Array.isArray(media.all) && media.all.length
      ? media.all
      : [
          ...(Array.isArray(media.photos)
            ? media.photos
            : []),

          ...(Array.isArray(media.videos)
            ? media.videos
            : [])
        ];

  const output = [];
  const seen = new Set();

  let photoIndex = 0;
  let videoIndex = 0;

  for (const item of all) {
    if (
      !item ||
      typeof item !== 'object'
    ) {
      continue;
    }

    const type = String(
      item.type || ''
    ).toLowerCase();

    if (
      type === 'photo' ||
      type === 'image'
    ) {
      const url = originalPhoto(
        item.url
      );

      if (!url || seen.has(url)) continue;

      seen.add(url);

      output.push({
        type: 'photo',
        label: `相片 ${++photoIndex}`,
        url,
        preview: item.url || url,
        width: number(item.width),
        height: number(item.height),
        format: photoFormat(url, item.format),
        quality: 'original'
      });

      continue;
    }

    if (
      [
        'video',
        'gif',
        'animated_gif'
      ].includes(type)
    ) {
      const best = bestMP4(item);

      if (!best || seen.has(best.url)) {
        continue;
      }

      seen.add(best.url);

      output.push({
        type:
          type === 'video'
            ? 'video'
            : 'gif',

        label:
          `${
            type === 'video'
              ? '影片'
              : 'GIF'
          } ${++videoIndex}`,

        url: best.url,

        preview:
          item.thumbnail_url ||
          item.preview_image_url ||
          '',

        width: best.width || null,
        height: best.height || null,
        bitrate: best.bitrate || null,
        format: 'mp4',
        quality: best.quality,
        optionsCount: best.optionsCount
      });

      continue;
    }

    if (type === 'mosaic_photo') {
      const raw =
        item.formats?.jpeg ||
        item.formats?.webp;

      const url = originalPhoto(raw);

      if (!url || seen.has(url)) continue;

      seen.add(url);

      output.push({
        type: 'photo',
        label: `拼圖 ${++photoIndex}`,
        url,
        preview: raw,
        width: number(item.width),
        height: number(item.height),
        format: photoFormat(url),
        quality: 'mosaic'
      });
    }
  }

  return output;
}

function fromVx(data) {
  const output = [];
  const seen = new Set();

  let photoIndex = 0;
  let videoIndex = 0;

  const entries =
    Array.isArray(data.media_extended) &&
    data.media_extended.length
      ? data.media_extended
      : (
          Array.isArray(data.mediaURLs)
            ? data.mediaURLs.map(
                url => ({ url })
              )
            : []
        );

  for (const item of entries) {
    if (!item?.url) continue;

    const urlObject = mediaUrl(item.url);

    if (
      !urlObject ||
      seen.has(urlObject.href)
    ) {
      continue;
    }

    seen.add(urlObject.href);

    if (
      urlObject.hostname === 'pbs.twimg.com'
    ) {
      const url = originalPhoto(item.url);

      if (!url) continue;

      output.push({
        type: 'photo',
        label: `相片 ${++photoIndex}`,
        url,
        preview: item.thumbnail_url || item.url,
        width: number(item.size?.width),
        height: number(item.size?.height),
        format: photoFormat(url),
        quality: 'original'
      });

    } else if (
      urlObject.hostname === 'video.twimg.com' &&
      urlObject.pathname.toLowerCase().endsWith('.mp4')
    ) {
      const dimensions = inferDimensions({
        url: item.url
      });

      output.push({
        type: 'video',
        label: `影片 ${++videoIndex}`,
        url: item.url,
        preview: item.thumbnail_url || '',
        width:
          dimensions.width ||
          number(item.size?.width) ||
          null,

        height:
          dimensions.height ||
          number(item.size?.height) ||
          null,

        bitrate: number(item.bitrate) || null,
        format: 'mp4',
        quality: 'partial',
        optionsCount: 1
      });
    }
  }

  return output;
}

function parseRetryAfter(value) {
  if (!value) return 0;

  const seconds = Number(value);

  if (
    Number.isFinite(seconds) &&
    seconds >= 0
  ) {
    return Math.ceil(seconds * 1000);
  }

  const date = Date.parse(value);

  return Number.isFinite(date)
    ? Math.max(0, date - Date.now())
    : 0;
}

async function fetchJsonOnce(url) {
  let response;

  try {
    response = await fetch(url, {
      headers: {
        'Accept': 'application/json',

        // 關鍵修復：主動提供非空 User-Agent。
        'User-Agent': APP_USER_AGENT
      },

      signal: AbortSignal.timeout(10000),
      redirect: 'follow'
    });

  } catch (cause) {
    const error = new Error(
      `連線失敗：${String(
        cause?.message || cause
      ).slice(0, 100)}`
    );

    error.status = 0;

    throw error;
  }

  const text = await response.text();

  let data = null;

  try {
    data = text
      ? JSON.parse(text)
      : null;

  } catch {
    const error = new Error(
      `HTTP ${response.status} 非 JSON 回應：${text.slice(0, 100)}`
    );

    error.status = response.status;

    error.retryAfterMs = parseRetryAfter(
      response.headers.get('retry-after')
    );

    throw error;
  }

  const apiCode = Number(data?.code);

  const effectiveStatus =
    !response.ok
      ? response.status
      : (
          apiCode > 0
            ? apiCode
            : response.status
        );

  if (
    !response.ok ||
    (apiCode > 0 && apiCode !== 200) ||
    !data
  ) {
    const detail =
      data?.message ||
      data?.error ||
      data?.status?.reason ||
      data?.reason ||
      '';

    const error = new Error(
      `HTTP ${response.status}` +
      (
        apiCode > 0 &&
        apiCode !== response.status
          ? ` / API code ${apiCode}`
          : ''
      ) +
      (
        detail
          ? `：${String(detail).slice(0, 120)}`
          : ''
      )
    );

    error.status = effectiveStatus;
    error.httpStatus = response.status;

    error.retryAfterMs = parseRetryAfter(
      response.headers.get('retry-after')
    );

    throw error;
  }

  return data;
}

async function getJson(
  url,
  sourceName = 'API'
) {
  const maxAttempts = 3;

  let lastError;

  for (
    let attempt = 0;
    attempt < maxAttempts;
    attempt++
  ) {
    try {
      return await fetchJsonOnce(url);

    } catch (error) {
      lastError = error;

      const status =
        Number(error.status) || 0;

      // 401 / 403 不作無意義重試。
      // 404 只重試一次。
      // 429、5xx 和網絡錯誤才使用退避重試。
      const retryable =
        status === 0 ||
        status === 408 ||
        status === 429 ||
        status === 404 ||
        (status >= 500 && status <= 599);

      if (
        !retryable ||
        attempt === maxAttempts - 1
      ) {
        break;
      }

      if (
        status === 404 &&
        attempt >= 1
      ) {
        break;
      }

      const retryAfter =
        Number(error.retryAfterMs) || 0;

      if (
        status === 429 &&
        retryAfter > 8000
      ) {
        error.message +=
          `；${sourceName} 要求等待 ${
            Math.ceil(retryAfter / 1000)
          } 秒，請稍後再試`;

        break;
      }

      const delays = [
        500,
        1200
      ];

      const delay = retryAfter > 0
        ? retryAfter
        : delays[
            Math.min(
              attempt,
              delays.length - 1
            )
          ];

      await wait(delay);
    }
  }

  throw lastError ||
    new Error(`${sourceName} 請求失敗`);
}

async function resolvePost(post) {
  const sources = [
    {
      name: 'FxTwitter v2',

      url:
        `https://api.fxtwitter.com/2/status/${post.id}`,

      parse: data => ({
        status: data.status,
        media: fromFx(data.status)
      })
    },

    {
      name: 'FxTwitter legacy',

      url:
        'https://api.fxtwitter.com/' +
        `${encodeURIComponent(post.handle)}/status/${post.id}`,

      parse: data => {
        const status =
          data.tweet || data.status;

        return {
          status,
          media: fromFx(status)
        };
      }
    },

    {
      name: 'VXTwitter',

      url:
        'https://api.vxtwitter.com/' +
        `${encodeURIComponent(post.handle)}/status/${post.id}`,

      parse: data => ({
        status: {
          id: data.tweetID || post.id,
          text: data.text || '',

          author: {
            name: data.user_name || '',
            screen_name: data.user_screen_name || ''
          }
        },

        media: fromVx(data)
      })
    }
  ];

  const errors = [];

  let skipFxLegacy = false;

  for (const source of sources) {
    if (
      source.name === 'FxTwitter legacy' &&
      skipFxLegacy
    ) {
      continue;
    }

    try {
      const data = await getJson(
        source.url,
        source.name
      );

      const parsed = source.parse(data);

      if (
        !parsed.status ||
        parsed.status.type === 'tombstone'
      ) {
        throw new Error(
          '帖子不可公開讀取'
        );
      }

      if (
        !Array.isArray(parsed.media) ||
        parsed.media.length === 0
      ) {
        throw new Error(
          'API 成功回應，但沒有找到可下載的 MP4／圖片'
        );
      }

      return {
        ...parsed,
        source: source.name
      };

    } catch (error) {
      errors.push(
        `${source.name}: ${
          String(
            error?.message || error
          ).slice(0, 120)
        }`
      );

      // FxTwitter v2 如果 401 / 429，
      // 不再浪費請求呼叫同一服務的 legacy 版本。
      if (
        source.name === 'FxTwitter v2' &&
        [401, 429].includes(
          Number(error.status)
        )
      ) {
        skipFxLegacy = true;
      }
    }
  }

  console.error(
    'X parsing failures for post',
    post.id,
    errors.join(' | ')
  );

  return { errors };
}

async function handleApi(request) {
  let post;

  try {
    post = parsePostLink(
      new URL(request.url)
        .searchParams
        .get('url')
    );

  } catch (error) {
    return json({
      ok: false,
      error: error.message,
      retryable: false
    }, 400);
  }

  const result = await resolvePost(post);

  if (result.errors) {
    const details = result.errors
      .join('；')
      .slice(0, 650);

    const isRateLimited =
      result.errors.some(text =>
        /HTTP 429|API code 429/i.test(text)
      );

    return json({
      ok: false,

      error: isRateLimited
        ? '解析服務目前限流，請稍後再試。' + details
        : '公開解析來源目前未能讀取帖子。' + details,

      detail: result.errors,
      retryable: true

    }, 503);
  }

  const author =
    result.status.author || {};

  return json({
    ok: true,
    source: result.source,

    post: {
      id:
        result.status.id || post.id,

      url:
        result.status.url || post.url,

      text:
        result.status.text || '',

      author: {
        name:
          author.name ||
          author.display_name ||
          '',

        username:
          author.screen_name ||
          author.username ||
          ''
      }
    },

    media: result.media
  });
}

function cleanFilename(value, fallback) {
  const filename = String(
    value || fallback
  )
    .replace(
      /[\r\n\\/"<>:|?*\x00-\x1f]/g,
      '_'
    )
    .slice(0, 120);

  return filename || fallback;
}

async function handleDownload(request) {
  if (
    !['GET', 'HEAD'].includes(request.method)
  ) {
    return new Response(
      'Method not allowed',
      { status: 405 }
    );
  }

  const params =
    new URL(request.url).searchParams;

  const upstreamUrl = mediaUrl(
    params.get('url')
  );

  if (!upstreamUrl) {
    return new Response(
      'Media host not allowed',
      { status: 403 }
    );
  }

  const headers = new Headers({
    'Accept': '*/*',
    'Accept-Encoding': 'identity'
  });

  // 保留 Safari 分段下載及續傳資訊。
  for (const name of [
    'range',
    'if-range',
    'if-none-match',
    'if-modified-since'
  ]) {
    const value = request.headers.get(name);

    if (value) {
      headers.set(name, value);
    }
  }

  let upstream;

  try {
    upstream = await fetch(
      upstreamUrl.toString(),
      {
        method: request.method,
        headers,
        redirect: 'follow'
      }
    );

  } catch (error) {
    console.error(
      'Media CDN fetch failed',
      error
    );

    return new Response(
      'Media CDN temporarily unavailable',
      { status: 502 }
    );
  }

  if (!upstream.ok) {
    return new Response(
      `Media CDN HTTP ${upstream.status}`,
      { status: upstream.status }
    );
  }

  const responseHeaders =
    new Headers();

  for (const name of [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified'
  ]) {
    const value =
      upstream.headers.get(name);

    if (value) {
      responseHeaders.set(name, value);
    }
  }

  const isVideo =
    upstreamUrl.hostname === 'video.twimg.com';

  const fallback = isVideo
    ? 'X-video.mp4'
    : 'X-photo.jpg';

  const filename = cleanFilename(
    params.get('filename'),
    fallback
  );

  const asciiFilename = filename.replace(
    /[^\x20-\x7e]/g,
    '_'
  );

  responseHeaders.set(
    'Content-Disposition',
    `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  );

  responseHeaders.set(
    'Cache-Control',
    'private, no-store'
  );

  responseHeaders.set(
    'X-Content-Type-Options',
    'nosniff'
  );

  return new Response(
    request.method === 'HEAD'
      ? null
      : upstream.body,

    {
      status: upstream.status,
      headers: responseHeaders
    }
  );
}

export default {
  async fetch(request, env) {
    const path =
      new URL(request.url).pathname;

    if (
      path === '/api' ||
      path === '/api/'
    ) {
      if (request.method !== 'GET') {
        return json({
          ok: false,
          error: 'Method not allowed'
        }, 405);
      }

      try {
        return await handleApi(request);

      } catch (error) {
        console.error(
          'API handler failed',
          error
        );

        return json({
          ok: false,
          error: '解析器內部錯誤，請查看 Cloudflare Logs',
          retryable: true
        }, 500);
      }
    }

    if (
      path === '/download' ||
      path === '/download/'
    ) {
      return handleDownload(request);
    }

    return env.ASSETS.fetch(request);
  }
};
